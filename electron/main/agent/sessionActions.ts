/**
 * The resume list's earlier sessions and what may be done with them (docs/design/agent-pane-controls.md "Earlier
 * sessions: archive, delete and Pi's list"). What main enforces here, whatever the renderer sends:
 *
 * - A session held anywhere in this profile offers no action and an action on it is refused: a broker the project's
 *   helper lists for ANY project (the helper on a host serves every project there; this machine's helper every local
 *   project), an agent the tab memory remembers for ANY project on any host (a remembered tab is restored by
 *   resuming its session), or a resume of it in flight. Not per project: Claude's SDK lists and deletes the
 *   sessions of every git worktree of the directory's repository, so a sibling worktree's project, or a second
 *   project on the same directory, can list a session another project's tab holds. A harness window of this
 *   profile's local cockpit-mux daemon, of ANY project (the harness and session id the window was started with,
 *   stored with it by the daemon), holds its session too. Anything that cannot be read fails closed, and the list
 *   says why (`actionsUnavailable`). Not covered: a harness typed at a shell prompt, a new Codex window, a session
 *   switched to inside the harness, a harness run outside this profile.
 * - A delete is irreversible: main asks for it itself, in a native dialog that names the session (title and id) and
 *   says it cannot be undone, after finding the session among the directory's; the renderer cannot skip it.
 * - Pi's earlier sessions are listed only for a directory Pi is approved to run in, from Pi's own session files read
 *   by the helper (Pi has no listing command), and only the sessions whose header names that directory.
 * - agy's earlier sessions (wave A3, rank 34) are listed only for a directory agy is approved to run in, by the helper's
 *   short `agy acp` (`session/list` with that directory; no session is opened), on the session's host either side.
 *   Titles are agy's text: shown as plain text, with control and invisible characters removed. agy has no archive or
 *   delete over ACP, so its sessions offer no action and every action is refused.
 * - grok's earlier sessions are listed the same way (a short `grok agent stdio`, `session/list` only), for a
 *   directory approved for grok, with no action; the same list is what a resume of one is checked against
 *   (`ipc/harnessTerminal.ts`).
 */
import { isAbsolute } from 'node:path';
import { stat } from 'node:fs/promises';
import { type ConsentScope, type ConsentStore, consentedRoot } from './consent';
import { isConsentRequired, type AgentSessionInfo, type HarnessId } from '@shared/agent/types';
import {
  AGY_NO_SESSION_ACTIONS,
  SESSION_HELD_MESSAGE,
  SESSION_STARTING_MESSAGE,
  isSessionAction,
  withoutHeldActions,
  type AgentSessionAction,
} from '@shared/agent/sessionActions';
import { MuxPreSpecWindowsError, MuxSpecUnsupportedError } from '../providers/local/muxHarnessWindows';
import { cleanServerText } from './host/elicitation';

/** The longest earlier-session title shown (the helper clips agy's at 200 characters too). */
const AGY_TITLE_LIMIT = 200;
/** Grok has no archive or delete the cockpit runs. */
export const GROK_NO_SESSION_ACTIONS = 'Grok sessions cannot be archived or deleted';
/** What an agy session with no title of its own is listed as. */
export const AGY_UNTITLED = 'Untitled Antigravity session';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** What holds a harness session in this profile (see the file comment). Each read fails closed. */
export interface HoldDeps {
  /** Every broker the project's helper lists for this profile, of ANY project. Rejects when the helper cannot be asked. */
  brokers(projectId: string): Promise<Array<{ harness: string; sessionId: string | null }>>;
  /** Every remembered, not closed agent of this profile, of ANY project on any host. Throws when not known. */
  remembered(): Array<{ harness: string; sessionId: string }>;
  /**
   * The harness and session id of every harness window of this profile's local cockpit-mux daemon, of ANY project
   * (`muxHarnessSessions`). Rejects when the daemon runs but cannot be read.
   */
  terminals(): Promise<Array<{ harness: string; sessionId: string }>>;
  /** A resume of the harness session is starting now (any project). */
  starting(harness: HarnessId, sessionId: string): boolean;
}

export interface SessionListDeps extends HoldDeps {
  /** The project runs on another host. */
  isRemote(projectId: string): boolean;
  /** This machine's harness lists (Claude and Codex through their adapters). */
  listLocal(harness: HarnessId, cwd: string, opts: { archived: boolean }): Promise<AgentSessionInfo[]>;
  /** The project's helper lists (a remote host's sessions, and Pi's session files on either side). */
  listHost(projectId: string, harness: HarnessId, cwd: string, opts: { archived: boolean }): Promise<AgentSessionInfo[]>;
  /** Flags the sessions this profile's helper runs (`fromCockpit`). */
  markCockpit(projectId: string, harness: HarnessId, sessions: AgentSessionInfo[]): Promise<AgentSessionInfo[]>;
  consentStore: ConsentStore;
  consentScope(projectId: string): ConsentScope;
}

export interface SessionActionDeps extends HoldDeps, Pick<SessionListDeps, 'isRemote' | 'listLocal' | 'listHost'> {
  /**
   * Main's own confirm of a delete (a native dialog naming the session): true only when the user chose to delete.
   * Never the renderer's word.
   */
  confirmDelete(harness: HarnessId, session: AgentSessionInfo, cwd: string): Promise<boolean>;
  actLocal(harness: HarnessId, cwd: string, id: string, action: AgentSessionAction, archived: boolean): Promise<void>;
  actHost(
    projectId: string,
    req: { harness: HarnessId; cwd: string; sessionId: string; action: AgentSessionAction; archived: boolean },
  ): Promise<void>;
}

/** An absolute directory that exists on this machine. */
async function localDirectory(cwd: string): Promise<string> {
  if (!isAbsolute(cwd)) throw new Error('the agent directory must be an absolute path');
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`not a directory: ${cwd}`);
  return cwd;
}

/** The harness sessions of `harness` held anywhere in this profile (see the file comment). Rejects when not known. */
async function heldBy(deps: HoldDeps, projectId: string, harness: HarnessId): Promise<{ has(id: string): boolean }> {
  const ids = new Set<string>();
  for (const b of await deps.brokers(projectId)) if (b.harness === harness && b.sessionId) ids.add(b.sessionId);
  for (const r of deps.remembered()) if (r.harness === harness) ids.add(r.sessionId);
  for (const t of await deps.terminals()) if (t.harness === harness) ids.add(t.sessionId);
  return { has: (id) => ids.has(id) || deps.starting(harness, id) };
}

/** The directory's earlier sessions in the given state, read as the list reads them. */
async function sessionsOf(
  deps: Pick<SessionListDeps, 'isRemote' | 'listLocal' | 'listHost'>,
  projectId: string,
  harness: HarnessId,
  cwd: string,
  archived: boolean,
): Promise<AgentSessionInfo[]> {
  return deps.isRemote(projectId)
    ? deps.listHost(projectId, harness, cwd, { archived })
    : deps.listLocal(harness, await localDirectory(cwd), { archived });
}

/**
 * The earlier sessions of `harness` in `cwd`, each with the actions it offers (none while it is held). `archived`:
 * only the archived ones. Pi: an empty list for a directory Pi is not approved to run in.
 */
export async function listEarlierSessions(
  deps: SessionListDeps,
  req: { projectId: string; harness: HarnessId; cwd: string; archived: boolean },
): Promise<AgentSessionInfo[]> {
  const { projectId, harness, archived } = req;
  let found: AgentSessionInfo[];
  if (harness === 'pi' || harness === 'agy' || harness === 'grok') {
    // None keeps an archive: an archived list is always empty.
    if (archived) return [];
    let root: string;
    try {
      // The directory the harness would run in (resolved once, as a start resolves it): Pi's session directory for it
      // is the one read, and agy is asked for that directory's sessions.
      root = await consentedRoot(deps.consentStore, harness, req.cwd, deps.consentScope(projectId));
    } catch (err) {
      if (isConsentRequired(err)) return [];
      throw err;
    }
    found = await deps.listHost(projectId, harness, root, { archived });
    // grok's list (the helper's short `grok agent stdio`) rejects when it cannot be read, never an empty list. Its
    // titles are its own text; a session with none shows its id. It offers no action.
    if (harness === 'grok') {
      found = found.map(({ actions: _none, ...s }) => ({ ...s, title: cleanServerText(s.title, AGY_TITLE_LIMIT) || s.id }));
    }
    // agy's titles are its own text (its first message): plain, one line, no control or invisible character.
    if (harness === 'agy') {
      found = found.map(({ actions: _none, ...s }) => ({ ...s, title: cleanServerText(s.title, AGY_TITLE_LIMIT) || AGY_UNTITLED }));
    }
  } else {
    // A host's earlier sessions are read on the host by its helper (a read: nothing is started or trusted); this
    // machine's files say nothing about them.
    found = await sessionsOf(deps, projectId, harness, req.cwd, archived);
  }
  const marked = await deps.markCockpit(projectId, harness, found);
  if (!marked.some((s) => s.actions)) return marked;
  let held: { has(id: string): boolean };
  try {
    held = await heldBy(deps, projectId, harness);
  } catch (err) {
    // What holds sessions is not known: none offers an action (fail closed), and the list says why.
    const actionsUnavailable = holdUnknownReason(err);
    return marked.map(({ actions, ...rest }) => (actions ? { ...rest, actionsUnavailable } : rest));
  }
  return withoutHeldActions(marked, new Set(marked.filter((x) => held.has(x.id)).map((x) => x.id)));
}

/** What the list says when what holds sessions cannot be read (every action refused). */
export function holdUnknownReason(err: unknown): string {
  if (err instanceof MuxSpecUnsupportedError || err instanceof MuxPreSpecWindowsError) return err.message;
  const why = err instanceof Error && err.message ? `: ${err.message}` : '';
  return `the cockpit could not check which tabs hold these sessions${why}`;
}

/** Refuses when the session is held anywhere in the profile, or when that cannot be read. */
async function refuseHeld(deps: HoldDeps, projectId: string, harness: HarnessId, sessionId: string): Promise<void> {
  let held: { has(id: string): boolean };
  try {
    held = await heldBy(deps, projectId, harness);
  } catch (err) {
    const why = err instanceof Error && err.message ? ` (${err.message})` : '';
    throw new Error(`Could not check whether a tab holds this session${why}; nothing was changed`);
  }
  if (deps.starting(harness, sessionId)) throw new Error(SESSION_STARTING_MESSAGE);
  if (held.has(sessionId)) throw new Error(SESSION_HELD_MESSAGE);
}

/**
 * Archive, unarchive or delete an earlier session. Refused, before anything is asked of the harness: an unknown
 * action or id, any Pi action, a session held anywhere in the profile (or when that cannot be read). A delete is done
 * only for a session the directory lists in that state, after main's own confirm, and is checked for holders again
 * after it. `cancelled`: the user declined the delete (nothing was changed).
 */
export async function runSessionAction(
  deps: SessionActionDeps,
  req: { projectId: string; harness: HarnessId; cwd: string; sessionId: unknown; action: unknown; archived: unknown },
): Promise<'done' | 'cancelled'> {
  const { projectId, harness, cwd } = req;
  if (!isSessionAction(req.action)) throw new Error('invalid session action');
  const action = req.action;
  if (typeof req.sessionId !== 'string' || !SESSION_ID_RE.test(req.sessionId)) throw new Error('invalid session id');
  const sessionId = req.sessionId;
  if (harness === 'pi') throw new Error('Pi sessions cannot be archived or deleted');
  if (harness === 'agy') throw new Error(AGY_NO_SESSION_ACTIONS);
  if (harness === 'grok') throw new Error(GROK_NO_SESSION_ACTIONS);
  const archived = req.archived === true;
  await refuseHeld(deps, projectId, harness, sessionId);
  if (action === 'delete') {
    const session = (await sessionsOf(deps, projectId, harness, cwd, archived)).find((x) => x.id === sessionId);
    if (!session) throw new Error('This session is no longer listed for this directory; nothing was changed');
    if (!(await deps.confirmDelete(harness, session, cwd))) return 'cancelled';
    // A tab may have taken the session while the dialog was open.
    await refuseHeld(deps, projectId, harness, sessionId);
  }
  if (deps.isRemote(projectId)) {
    await deps.actHost(projectId, { harness, cwd, sessionId, action, archived });
  } else {
    await deps.actLocal(harness, await localDirectory(cwd), sessionId, action, archived);
  }
  return 'done';
}

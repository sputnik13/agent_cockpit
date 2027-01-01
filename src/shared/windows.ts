/**
 * Window records as the renderer sees them (`windows:list`, `evt:windows-changed`; step 4 of
 * docs/ARCHITECTURE.md "Moving Windows Between Projects"). Main owns the records (`agent_cockpit_windows`); the renderer never writes
 * one. The table is the membership; the strip's order stays in the renderer (`agent-cockpit:tabs:<projectId>`).
 */
import type { HarnessTerminalSpec } from './agent/terminalCommand';
import type { HarnessId } from './agent/types';
import type { Location } from './hostProject/keys';
import type { ConnectionStatus } from './providers/types';

/** One agent window of a project (its id is the agent id). */
export interface AgentWindowInfo {
  id: string;
  projectId: string;
  kind: 'agent';
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  directory: string;
  /** Null for a harness this build does not know. */
  harness: HarnessId | null;
  title: string | null;
  /** Stable profile key when the window is bound to a named home. */
  launchProfile?: string;
  /**
   * The location the window resolves to (`windowLocationOf`), which the panels follow to; absent from
   * an older main or when the project's home cannot be keyed.
   */
  location?: Location;
}

/** A project's window records changed: re-read `windows:list`. */
export interface WindowsChangedEvent {
  projectId: string;
}

/**
 * A recorded mux terminal window of a project on a host other than its home: recorded on the first
 * topology listing of the project's attachment to that host, removed only by a confirmed user close.
 */
export interface TerminalWindowInfo {
  id: string;
  projectId: string;
  kind: 'terminal';
  hostId: string;
  directory: string;
  /** The daemon pane key of the window's first terminal pane (its durable reference). */
  backendRef: string | null;
  title: string | null;
  /**
   * The terminal scope the window's IPC is addressed by (`@shared/hostProject/scope`). Never persisted and never a
   * project id: use it only for terminal and mux calls.
   */
  scopeId: string;
  /**
   * The location the window resolves to (`windowLocationOf`, the same rule as an agent window's), which the panels
   * follow to; absent from an older main.
   */
  location?: Location;
}

/**
 * What `windows:forget-terminal` did: the record is marked closed (`ok`), or it was refused because the window's
 * connected host still lists it (`host-can-destroy`: close it normally), the connected host was not listed since it
 * connected so it is not known whether it can (`unknown`: try again once it is listed), or there is no such terminal
 * record (`not-found`).
 */
export type WindowForgetResult =
  | { ok: true }
  | { ok: false; reason: 'host-can-destroy' | 'unknown' | 'not-found' };

/**
 * What a create asks main for (`windows:create`): a window of `kind` for `projectId` on `hostId` in `directory`.
 * A terminal window is created by main, which answers with it. An agent request is only checked here (host,
 * directory, approval), on any host main knows; the session itself is started with `agent:start`, naming that host.
 */
export interface WindowCreateRequest {
  projectId: string;
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  kind: 'terminal' | 'agent';
  /** Absolute directory on that host. */
  directory: string;
  /** Required for an agent window. */
  harness?: HarnessId;
  /** An agent session to resume (an agent window). */
  resume?: string;
  /**
   * A terminal request only: connect the project to the host and check the directory, and make NO window (the
   * offline card's Reconnect). The answer then carries neither `terminalId` nor `window`.
   */
  connectOnly?: true;
  /**
   * A terminal request only: run this harness session in the new window instead of a shell, in `directory` (the
   * New agent dialog's "Open in terminal"). Main guards it and adds a Pi tool level itself. The answer is
   * `agent-consent-required` when the folder is not approved for the harness.
   */
  harnessTerminal?: Omit<HarnessTerminalSpec, 'cwd' | 'toolAccess'>;
}

/** Why main refused a `windows:create` (each has a sentence for the user in `message`). */
export type WindowCreateRefusal =
  | 'invalid'
  | 'unknown-project'
  | 'unknown-host'
  | 'host-not-connected'
  | 'directory-missing'
  /** The harness is not approved for this directory on this host: approve it, then ask again. */
  | 'agent-consent-required'
  /** A name-only project could not be placed at the window's host and directory (a store failure). */
  | 'failed';

export type WindowCreateResult =
  | {
      ok: true;
      kind: 'terminal' | 'agent';
      hostId: string;
      /** The terminal scope the window's terminal IPC is addressed by (the project id at its home). */
      scopeId: string;
      /** The directory as the host resolved it (its real path). */
      directory: string;
      /**
       * A terminal main created on the project folder's host: the pane key of its first pane. The renderer shows
       * its tab from the daemon's listing of that key; no window record exists for it.
       */
      terminalId?: string;
      /** A terminal main created on another host: its window record, as `windows:list-terminals` lists it. */
      window?: TerminalWindowInfo;
    }
  | { ok: false; reason: WindowCreateRefusal; message: string };

/** Navigation (`nav:set`): which project (and, when known, which window) the user is on. Connects in the background. */
export interface NavSetRequest {
  projectId: string;
  windowId?: string | null;
}

/** The status of a project's attachment to a host other than its home (`evt:scope-status`). */
export interface ScopeStatusEvent {
  scopeId: string;
  projectId: string;
  hostId: string;
  status: ConnectionStatus;
}

// ---------------------------------------------------------------------------------------------------------------
// Moving windows, project create/delete/merge and orphans (docs/ARCHITECTURE.md "Moving Windows Between Projects"
// "Moving a window between projects"). Main decides and does everything; the renderer only asks and draws the reply.

/** Which window a `windows:move` names. */
export type WindowMoveTarget =
  /** An agent window: its id is the agent id (`AgentWindowInfo.id`). */
  | { kind: 'agent'; agentId: string }
  /**
   * A cockpit-mux terminal window: `scopeId` is the terminal scope its IPC is addressed by (the project id at its
   * home, `TerminalWindowInfo.scopeId` elsewhere); `paneKey` is the app's key of any terminal pane in it (the durable
   * reference); `windowIdHint` is the daemon window id the strip last saw (a hint only: the key decides).
   */
  | { kind: 'terminal'; scopeId: string; paneKey: string; windowIdHint?: string };

/** `windows:move`: move one window of `projectId` (its current project) into `targetProjectId`. */
export interface WindowMoveRequest {
  projectId: string;
  window: WindowMoveTarget;
  targetProjectId: string;
}

/** Why main refused a `windows:move` (each has a sentence for the user in `message`). */
export type WindowMoveRefusal =
  | 'invalid'
  | 'unknown-project'
  | 'unknown-window'
  | 'same-project'
  | 'host-not-connected'
  /** The host's mux daemon predates `window.move`: reconnect the project to update it, then move again. */
  | 'mux-update-required'
  /** The window holds its session's first tab (the root pane the daemon keeps for the session): not movable. */
  | 'first-tab'
  /**
   * The window is a tab of the FIRST terminal session this host's mux daemon ever started (logical `session-1`,
   * which also backs the recovery record older versions read), or that recovered record itself: not movable.
   */
  | 'legacy-primary'
  /** The window is the Run panel's own terminal, not a tab: it stays with its project. */
  | 'run-window'
  /** Every pane of the window's terminal session has exited: close the tab instead. */
  | 'exited'
  /** Every terminal tab of the target project has exited: close those tabs, or open a new one there, first. */
  | 'target-exited'
  | 'failed';

export type WindowMoveResult =
  | {
      ok: true;
      kind: 'agent' | 'terminal';
      /** The window record id (the agent id for an agent window). */
      windowId: string;
      projectId: string;
      targetProjectId: string;
      hostId: string;
      /** The target was a name-only project and is now located at the window's host and directory. */
      promoted: boolean;
      /** The terminal scopes to re-read (`mux-topology:list`) for a moved mux window: source first, then target. */
      scopes: string[];
    }
  | { ok: false; reason: WindowMoveRefusal; message: string };

/** A project with a name only (`projects:create`): no home yet; its first window (moved or created) locates it. */
export interface NameOnlyProjectInfo {
  id: string;
  label: string;
  sortOrder: number;
}

export type ProjectCreateResult =
  | { ok: true; project: NameOnlyProjectInfo }
  | { ok: false; reason: 'invalid'; message: string };

/**
 * `projects:rename {projectId, label}`: a project's name, listed or name-only. Only the name changes: the project's
 * sessions stay connected (a connection edit is `projects:update`, which reconnects).
 */
export type ProjectRenameResult =
  | { ok: true; label: string }
  | { ok: false; reason: 'invalid' | 'unknown-project'; message: string };

/**
 * What happens to a deleted project's windows; there is no default: the renderer must name one.
 * `move`: every window moves into `targetProjectId` first (any refusal stops the delete; nothing is removed).
 * `close`: every window is closed as a tab close does (agent sessions stop, mux windows are destroyed).
 * `keep`: the windows' records stay as orphans (`windows:list-orphans`) and their sessions keep running on the host.
 */
export type ProjectDeleteDisposition =
  | { kind: 'move'; targetProjectId: string }
  | { kind: 'close' }
  | { kind: 'keep' };

export type ProjectDeleteRefusal =
  | 'invalid'
  | 'unknown-project'
  | 'same-project'
  | 'unknown-target'
  | 'host-not-connected'
  /** Some windows could not be moved or closed: the project stays, with the windows listed in `remaining`. */
  | 'windows-remain'
  | 'failed';

export type ProjectDeleteResult =
  | { ok: true; moved: number; closed: number; kept: number }
  | {
      ok: false;
      reason: ProjectDeleteRefusal;
      message: string;
      /** Window ids still in the project (`windows-remain`), each with the refusal that kept it. */
      remaining?: { windowId: string; reason: WindowMoveRefusal | 'failed'; message: string }[];
      /** `windows-remain`: the windows that did move (or close) before the delete stopped; they stay where they went. */
      moved?: number;
      closed?: number;
    };

/** A window whose project was deleted with `keep` (proposal 2.2): listed until the user acts on it. */
export interface OrphanWindowInfo {
  id: string;
  kind: 'agent' | 'terminal';
  /** The deleted project's id (move it with `windows:move` naming this as `projectId`). */
  formerProjectId: string;
  hostId: string;
  directory: string;
  harness: HarnessId | null;
  title: string | null;
}

/** `windows:list-orphans`: the orphans, and whether the one-time notice is still to be shown. */
export interface OrphanWindowsList {
  windows: OrphanWindowInfo[];
  /** True while an orphan has not been acknowledged (`windows:acknowledge-orphans`). */
  notice: boolean;
}

/** `windows:acknowledge-orphans`: `invalid` when the request is not a list of ids (nothing is stored). */
export type OrphanAcknowledgeResult = { ok: true } | { ok: false; reason: 'invalid' };

/**
 * `windows:forget-orphan`: the record leaves (an agent window's tab memory entry too, so its session no longer
 * counts as held); nothing on the host is touched. `memory-failed`: an agent window's tab memory could not be
 * changed (a newer build's file, a failed save), so its record is kept and its session still counts as held.
 */
export type OrphanForgetResult = { ok: true } | { ok: false; reason: 'not-found' | 'memory-failed' };

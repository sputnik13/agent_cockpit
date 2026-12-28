/**
 * Presences as pure derivations (docs/ARCHITECTURE.md "One Status per Presence"). A presence is a project's live
 * session on one host; its status is one entry of the presence store, keyed by its terminal scope id (the project
 * id on the project folder's host, `projectId NUL hostId` elsewhere). Everything a surface shows about connection
 * (the status bar, the host list, the project tab, a tab's strike-through, the offline card) is computed here from
 * that map and an explicit project and host: nothing in this module reads a store, so nothing in it can read the
 * active project.
 */
import type { ConnectionState, ConnectionStatus } from '@shared/providers/types';
import { isHomeScopeId, parseTerminalScopeId, terminalScopeId } from '@shared/hostProject/scope';

/** The presence store's map: a status per scope id. */
export type PresenceStatuses = Readonly<Record<string, ConnectionStatus>>;

/**
 * `statuses` with `status` recorded for the presence `scopeId`: the SAME object when the status is the one already
 * held (same state, time and detail), so the same status sent again re-renders no reader and shows no edge twice.
 * The one way a status is written, for both of main's feeds.
 */
export function withPresenceStatus(statuses: PresenceStatuses, scopeId: string, status: ConnectionStatus): PresenceStatuses {
  const held = statuses[scopeId];
  if (held !== undefined && held.state === status.state && held.since === status.since && held.detail === status.detail) {
    return statuses;
  }
  return { ...statuses, [scopeId]: status };
}

/**
 * The entries of project folder presences only (keyed by project id): what everything that means "the project's own
 * session" iterates (`panelDataSync`'s load and teardown, the panels' location liveness). A presence on another
 * host is never one of them: its teardown is its own (`windows/scopeStatusStore.ts`).
 */
export function homeStatusEntries(statuses: PresenceStatuses): Array<[string, ConnectionStatus]> {
  return Object.entries(statuses).filter(([scopeId]) => isHomeScopeId(scopeId));
}

/** A project's presence on one host. */
export interface Presence {
  /** The key of its status in the presence store. Never shown, stored or put in the DOM (it may hold a NUL). */
  scopeId: string;
  projectId: string;
  hostId: string;
  /** The presence on the host of the project's own folder. */
  projectFolder: boolean;
  /** Null: main has reported nothing for it in this run (never connected). */
  status: ConnectionStatus | null;
}

/** The presence store's key for `projectId` on `hostId`, given the host of the project's own folder. */
export function presenceScopeId(projectId: string, hostId: string, projectFolderHostId: string | null): string {
  return terminalScopeId(projectId, hostId, projectFolderHostId);
}

/** The status of one presence, named by project and host. */
export function presenceStatusOf(
  statuses: PresenceStatuses,
  projectId: string,
  hostId: string,
  projectFolderHostId: string | null,
): ConnectionStatus | null {
  return statuses[presenceScopeId(projectId, hostId, projectFolderHostId)] ?? null;
}

/**
 * Every presence of a project, the project folder's first: one per host the project uses (`usedHostIds`: the hosts
 * of its recorded windows and of anything waiting to open) and per host main has reported a status for. A project
 * with no folder host known (`projectFolderHostId` null) has none.
 */
export function presencesOf(input: {
  projectId: string;
  projectFolderHostId: string | null;
  usedHostIds: readonly string[];
  statuses: PresenceStatuses;
}): Presence[] {
  const { projectId, projectFolderHostId, usedHostIds, statuses } = input;
  if (projectFolderHostId === null) return [];
  const hostIds: string[] = [projectFolderHostId];
  const add = (hostId: string): void => {
    if (hostId && !hostIds.includes(hostId)) hostIds.push(hostId);
  };
  for (const hostId of usedHostIds) add(hostId);
  for (const scopeId of Object.keys(statuses)) {
    const parsed = parseTerminalScopeId(scopeId);
    // A host nothing uses (no record, nothing waiting) is one of the project's hosts only while it is up or on its way:
    // main keeps an attachment after its last window closes, and one that then goes down is not a host the project
    // has any window on, so it neither strikes anything nor shows `! host`.
    if (parsed && parsed.projectId === projectId && parsed.hostId !== null) {
      const state = statuses[scopeId]?.state;
      if (state === 'connected' || state === 'connecting' || state === 'reconnecting') add(parsed.hostId);
    }
  }
  return hostIds.map((hostId) => {
    const scopeId = presenceScopeId(projectId, hostId, projectFolderHostId);
    return { scopeId, projectId, hostId, projectFolder: hostId === projectFolderHostId, status: statuses[scopeId] ?? null };
  });
}

type MaybeStatus = Pick<ConnectionStatus, 'state'> | null | undefined;

/** Connected. */
export const isUp = (status: MaybeStatus): boolean => status?.state === 'connected';
/** Connecting or reconnecting. */
export const isBusy = (status: MaybeStatus): boolean => status?.state === 'connecting' || status?.state === 'reconnecting';
/** Not connected and not on its way: disconnected, failed, or never reported in this run. */
export const isDown = (status: MaybeStatus): boolean => !isUp(status) && !isBusy(status);

/**
 * Whether a tab on this presence shows the offline card in place of its body. A presence on another host: whenever
 * it is not connected. The project folder's presence: while it is disconnected, failed or connecting; it keeps its
 * terminals on screen through `reconnecting` (nothing was torn down, `panelDataSync`) and before main reported
 * anything (the project is being opened).
 */
export function showsOfflineCard(presence: Pick<Presence, 'projectFolder' | 'status'>): boolean {
  const state: ConnectionState | null = presence.status?.state ?? null;
  if (!presence.projectFolder) return state !== 'connected';
  return state === 'disconnected' || state === 'failed' || state === 'connecting';
}

/**
 * Whether a tab on this presence is struck through: its host is down (a host on its way is not). One rule for every
 * tab. A presence main has reported nothing for: on another host it was never connected in this run (its windows
 * are recorded, so their tabs stay in place, struck through); on the project folder's host the project is still
 * being opened (its tabs are listed only once it is connected), so nothing is struck through.
 */
export function tabOffline(presence: Pick<Presence, 'projectFolder' | 'status'>): boolean {
  if (presence.status === null) return !presence.projectFolder;
  return isDown(presence.status);
}

export type PresenceTone = 'neutral' | 'accent' | 'added' | 'removed' | 'warn';

/** A project's presences as its tab shows them. */
export interface ProjectPresenceSummary {
  /** The dot: every presence together. */
  tone: PresenceTone;
  pulse: boolean;
  /**
   * The hosts behind the `! host` badge, in presence order: hosts that are down while the project is otherwise in
   * use, or whose connection failed. Empty: no badge.
   */
  downHostIds: string[];
  connected: number;
  total: number;
}

/**
 * Summarize a project's presences for its tab.
 *
 * - Nothing reported in this run: the project is not open (`accent` for the active tab, as before a status arrives).
 * - Any presence connecting or reconnecting: `warn`, pulsing. A host main has not reported yet is not counted as
 *   down meanwhile (its connect is about to be asked), so a project whose hosts are all still connecting has no badge.
 * - Every presence connected: `added`.
 * - Some connected, some down (reported down, or never connected): `warn` and the badge names the down hosts.
 * - None connected: `removed` and the badge when a connection failed; else `neutral` and no badge (the project is
 *   simply not connected, by the user or by the idle limit).
 */
export function summarizePresences(presences: readonly Presence[], opts: { active: boolean }): ProjectPresenceSummary {
  const total = presences.length;
  const connected = presences.filter((p) => isUp(p.status)).length;
  if (presences.every((p) => p.status === null)) {
    return { tone: opts.active ? 'accent' : 'neutral', pulse: false, downHostIds: [], connected, total };
  }
  const busy = presences.some((p) => isBusy(p.status));
  const inUse = connected > 0 || busy;
  const failed = presences.filter((p) => p.status?.state === 'failed');
  const down = inUse ? presences.filter((p) => (p.status === null ? !busy : isDown(p.status))) : failed;
  const downHostIds = down.map((p) => p.hostId);
  if (busy) return { tone: 'warn', pulse: true, downHostIds, connected, total };
  if (connected === total) return { tone: 'added', pulse: false, downHostIds, connected, total };
  if (inUse) return { tone: 'warn', pulse: false, downHostIds, connected, total };
  return { tone: failed.length > 0 ? 'removed' : 'neutral', pulse: false, downHostIds, connected, total };
}

/** A presence's state in the words a row says it with (no duration): "connected", "connecting", "not connected", "failed". */
export function presenceStateWord(status: MaybeStatus): string {
  switch (status?.state) {
    case 'connected':
      return 'connected';
    case 'connecting':
      return 'connecting';
    case 'reconnecting':
      return 'reconnecting';
    case 'failed':
      return 'failed';
    default:
      return 'not connected';
  }
}

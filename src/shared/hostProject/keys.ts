/**
 * Key builders of the host/project model (docs/DESIGN.md "Projects and windows (persisted data)").
 *
 * Every string built here is persisted (a table column, a file key) or names state on a host, so its
 * exact form is a compatibility contract: `modelKeys.test.ts` pins each one with golden strings, and a
 * change to any of them re-keys existing data. Change a builder only together with a migration that
 * carries the old form forward.
 *
 * Pure: no Node or DOM imports (shared by main and, later, the renderer).
 */
import { LOCAL_HOST_ID } from '../hosts';
import { agentPaneKey } from '../agent/panes';

export { LOCAL_HOST_ID, agentPaneKey };

/** Separates the host id from the root in a location key (neither part may contain it). */
export const LOCATION_KEY_SEPARATOR = '\0';

/** A location: a directory root on one host. */
export interface Location {
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  /** Absolute directory root (the main worktree root of a repository, else the directory itself). */
  root: string;
}

/** Thrown when a key cannot be built from (or parsed into) valid parts. */
export class ModelKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelKeyError';
  }
}

/** True for an absolute POSIX path (`/…`) or an absolute Windows path (`C:\…`, `C:/…`). */
function isAbsoluteRoot(root: string): boolean {
  return root.startsWith('/') || /^[A-Za-z]:[\\/]/.test(root);
}

/**
 * The canonical form of a location root: trailing separators removed (a root of `/` stays `/`). No
 * other normalization: resolving symlinks or `..` is I/O on the host, done before a root is keyed.
 */
export function canonicalRoot(root: string): string {
  if (typeof root !== 'string' || root.length === 0) throw new ModelKeyError('location root is empty');
  if (root.includes(LOCATION_KEY_SEPARATOR)) throw new ModelKeyError('location root contains NUL');
  if (!isAbsoluteRoot(root)) throw new ModelKeyError(`location root is not absolute: ${root}`);
  const trimmed = root.replace(/[\\/]+$/, '');
  if (trimmed === '') return '/';
  // A bare drive (`C:`) keeps its separator so it stays absolute.
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}${root.charAt(2)}`;
  return trimmed;
}

function checkHostId(hostId: string): void {
  if (typeof hostId !== 'string' || hostId.length === 0) throw new ModelKeyError('host id is empty');
  if (hostId.includes(LOCATION_KEY_SEPARATOR)) throw new ModelKeyError('host id contains NUL');
}

/**
 * The key of a location: `hostId NUL root` (root canonical). Persisted in
 * `agent_cockpit_note_locations.location_key` and used to key per-location state.
 */
export function locationKey(hostId: string, root: string): string {
  checkHostId(hostId);
  return `${hostId}${LOCATION_KEY_SEPARATOR}${canonicalRoot(root)}`;
}

/** The location a key names, or null for a string that is not a valid location key. */
export function parseLocationKey(key: string): Location | null {
  if (typeof key !== 'string') return null;
  const at = key.indexOf(LOCATION_KEY_SEPARATOR);
  if (at <= 0) return null;
  const hostId = key.slice(0, at);
  const root = key.slice(at + 1);
  try {
    if (locationKey(hostId, root) !== key) return null; // not canonical
  } catch {
    return null;
  }
  return { hostId, root };
}

/**
 * The window-record id of an agent window: the agent id itself. The saved strip key, the tab label,
 * the permission record and the mux pane key (`agent:<id>`, {@link agentPaneKey}) are all keyed by
 * the agent id, so a second id would orphan all four.
 */
export function agentWindowId(agentId: string): string {
  if (typeof agentId !== 'string' || agentId.length === 0) throw new ModelKeyError('agent id is empty');
  return agentId;
}

/**
 * The mux daemon namespace of a project on a host: the project id, unchanged by step 4 (a migrated
 * project finds its sessions on every host with no change there).
 */
export function muxNamespaceKey(projectId: string): string {
  if (typeof projectId !== 'string' || projectId.length === 0) throw new ModelKeyError('project id is empty');
  return projectId;
}

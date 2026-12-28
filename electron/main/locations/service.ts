/**
 * Location-addressed reads in main: a renderer call may name `{hostId, root}` instead of a project.
 * Main serves it only for a location a record it owns names (a project's home, a window record's location, a stored
 * terminal folder, or a panel pin), on that record's host; anything else is refused with a typed reason. A read never connects a host: one whose host is
 * not connected fails with `HostNotConnectedError`.
 *
 * Pure: the records, the known hosts and the read surfaces come from `deps` (production: ./index.ts).
 */
import { canonicalRoot, LOCATION_KEY_SEPARATOR, type Location } from '@shared/hostProject/keys';
import { sameLocation, windowLocationOf } from '@shared/hostProject/panelLocation';
import { LocationRefusedError } from './errors';
import type { LocationReads } from './types';
import type { ConnectionSpec } from '../providers/types';
import type { WindowRecord } from '../store/windows';

/** A location a record main owns names, with the project that owns the record. */
export interface OwnedLocation {
  projectId: string;
  hostId: string;
  /** Absolute; compared in canonical form. */
  root: string;
}

/** What one location-addressed read runs on. */
export interface LocationTarget {
  /** The location, root canonical. */
  location: Location;
  reads: LocationReads;
  /** Whether the byte-exact reads (`readFileBytes` without a ref, `exportFile`) are available. */
  byteExact: boolean;
}

export interface LocationServiceDeps {
  /** Every location a record names: each project's home, pin, window record's location and stored terminal folder. */
  owned(): OwnedLocation[];
  /** Host ids main knows besides those of `owned()` (the host records, `local`). */
  knownHostIds(): readonly string[];
  /**
   * The read surface of an owned location; throws `HostNotConnectedError` when its host is not connected. `projectId`
   * is the project the call named, if any; it is NOT preferred for anything: a remote location's byte-exact reads
   * borrow the SFTP of the first connected remote project on the host (`SessionManager.listOpen()` order), looked up
   * again at each read.
   */
  target(location: Location, projectId?: string): LocationTarget;
}

function canonicalOrNull(root: string): string | null {
  try {
    return canonicalRoot(root);
  } catch {
    return null;
  }
}

/** Parse a renderer-supplied location, or throw `LocationRefusedError('invalid')`. Returns the canonical root. */
export function parseLocation(raw: unknown): Location {
  const v = raw as { hostId?: unknown; root?: unknown } | null;
  if (!v || typeof v !== 'object' || typeof v.hostId !== 'string' || typeof v.root !== 'string') {
    throw new LocationRefusedError('invalid', 'invalid location: expected {hostId, root}');
  }
  if (v.hostId.length === 0 || v.hostId.includes(LOCATION_KEY_SEPARATOR)) {
    throw new LocationRefusedError('invalid', 'invalid location: bad host id');
  }
  const root = canonicalOrNull(v.root);
  if (root === null) throw new LocationRefusedError('invalid', 'invalid location: root must be absolute');
  return { hostId: v.hostId, root };
}

export class LocationService {
  constructor(private readonly deps: LocationServiceDeps) {}

  /**
   * The location `raw` names, if a record main owns names it on that host; with `projectId`, it must also be one of
   * that project's. Refusals: `invalid`, `host-mismatch` (the root is owned, on another host), `unknown-host`,
   * `unknown-location`, `project-mismatch`.
   */
  resolve(raw: unknown, projectId?: string): Location {
    const location = parseLocation(raw);
    const all = this.deps.owned();
    const owned = all.filter((o) => canonicalOrNull(o.root) === location.root);
    const here = owned.filter((o) => o.hostId === location.hostId);
    if (here.length === 0) {
      if (owned.length > 0) {
        throw new LocationRefusedError('host-mismatch', `location refused: ${location.root} is not on host ${location.hostId}`);
      }
      const hosts = new Set<string>([...this.deps.knownHostIds(), ...all.map((o) => o.hostId)]);
      if (!hosts.has(location.hostId)) {
        throw new LocationRefusedError('unknown-host', `location refused: unknown host ${location.hostId}`);
      }
      throw new LocationRefusedError('unknown-location', `location refused: no record names ${location.root}`);
    }
    if (projectId !== undefined && !here.some((o) => o.projectId === projectId)) {
      throw new LocationRefusedError('project-mismatch', `location refused: not a location of project ${projectId}`);
    }
    return location;
  }

  /** Every location a record main owns names, with its project. */
  owned(): OwnedLocation[] {
    return this.deps.owned();
  }

  /** {@link resolve}, then the location's read surface (throws `HostNotConnectedError` for a host that is down). */
  target(raw: unknown, projectId?: string): LocationTarget {
    return this.deps.target(this.resolve(raw, projectId), projectId);
  }
}

/**
 * Every location the given records name: each project's home (`homeOf`; a spec with no host identity names none),
 * each explicit panel pin of an existing project, each window record's location — its resolved root, else (unresolved) the project's home when its directory is
 * inside the home on the same host, else its directory (proposal Q2 `location_root`) — and, by the same rule, the
 * folder each terminal on a project folder's host was started in (`terminalFolders`: those terminals have no window
 * record; only a folder stored for the host the project folder is on NOW counts, which is the one the renderer is
 * told).
 */
export function ownedLocationsOf(
  projects: ReadonlyArray<{ id: string; connection: ConnectionSpec }>,
  windows: ReadonlyArray<Pick<WindowRecord, 'projectId' | 'hostId' | 'directory' | 'locationRoot'>>,
  homeOf: (spec: ConnectionSpec) => Location,
  /** Explicit panel pins: a pinned location stays the project's even with no window there. */
  pins: ReadonlyArray<OwnedLocation> = [],
  /** The stored folders of terminals on their project folder's host. */
  terminalFolders: ReadonlyArray<{ projectId: string; hostId: string; directory: string }> = [],
): OwnedLocation[] {
  const owned: OwnedLocation[] = [];
  const homes = new Map<string, Location>();
  for (const project of projects) {
    let home: Location;
    try {
      home = homeOf(project.connection);
    } catch {
      continue;
    }
    homes.set(project.id, home);
    owned.push({ projectId: project.id, ...home });
  }
  for (const w of windows) {
    owned.push({ projectId: w.projectId, ...windowLocationOf(w, homes.get(w.projectId) ?? null) });
  }
  for (const f of terminalFolders) {
    const home = homes.get(f.projectId);
    if (!home || home.hostId !== f.hostId) continue;
    const at = windowLocationOf(f, home);
    // A folder inside the project folder is the project folder (owned above).
    if (!sameLocation(at, home)) owned.push({ projectId: f.projectId, ...at });
  }
  // Only a project that still exists keeps its pin (a removed project's meta row is kept, unlisted).
  const ids = new Set(projects.map((p) => p.id));
  for (const pin of pins) if (ids.has(pin.projectId)) owned.push(pin);
  return owned;
}

/**
 * The folder of every project whose home is on `hostId` (`homeOf`; a project whose host does not resolve names none).
 * A panel location that contains one of them is too broad to watch (`SessionManager.tooBroadToWatch`).
 */
export function projectRootsOnHost(
  projects: ReadonlyArray<{ connection: ConnectionSpec }>,
  homeOf: (spec: ConnectionSpec) => Location,
  hostId: string,
): string[] {
  const roots: string[] = [];
  for (const project of projects) {
    let home: Location;
    try {
      home = homeOf(project.connection);
    } catch {
      continue;
    }
    if (home.hostId === hostId) roots.push(home.root);
  }
  return roots;
}

/** A service that owns no location: every location-addressed call is refused (no service wired, e.g. tests). */
export const NO_LOCATIONS = new LocationService({
  owned: () => [],
  knownHostIds: () => [],
  target: () => {
    throw new LocationRefusedError('unknown-location', 'location refused: no location service');
  },
});

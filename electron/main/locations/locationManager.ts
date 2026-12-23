/**
 * LocationManager: the one owner of filesystem watches by LOCATION (a directory root on one host), shared by every
 * holder of that location (docs/ARCHITECTURE.md "Watch ownership by location (host and root)").
 *
 * - **One primary watch per live location.** A location is live while it has at least one holder. Holders are a SET
 *   keyed by holder id (today a project's session; later a pin or a window), never a counter: holding twice is one
 *   reference, and releasing a holder that does not hold is a no-op, so no holder can end another's watch.
 * - **At most one extra watch per location**, rooted at the selected worktree when it lies OUTSIDE the location root
 *   (local_repo_explorer-g1je, re-keyed from per project to per location). It follows the selection, never the
 *   worktree list. Two projects on one location share it: the latest selection wins.
 * - **The watches are subscribed through a holder's source** (its provider). When the holder whose source carries a
 *   watch leaves while others remain, the watch is handed off: subscribed again through a remaining holder's source,
 *   then the old one is ended. A change in the gap between the old owner's teardown and the new subscription can be
 *   missed (a local provider closes its own watches in `disconnect()` before its holder is released).
 * - **Events fan out** to every project holding the location, each once, in holder order.
 *
 * "What to watch" is still `src/shared/watch/policy.ts` alone; this module decides only how many watches exist and
 * who hears them. Teardown edges are the holders' (SessionManager: disconnected/failed, eviction, closeAll).
 */
import { homedir } from 'node:os';
import { isTooBroadDirectory } from '@shared/paths/directoryFloor';
import { LOCAL_HOST_ID, LOCATION_KEY_SEPARATOR, locationKey, type Location } from '@shared/hostProject/keys';
import type { WatchEvent, WatchSubscription } from '../providers/types';
import type { LocationWatchSource } from './types';

/** One reference to a location. */
export interface LocationHolder {
  /** Unique per holder (e.g. `session:<projectId>`); holding again under the same id is one reference. */
  id: string;
  /** The project the holder belongs to: watch events reach it. */
  projectId: string;
  /** What this holder can subscribe the location's watches through. */
  source: LocationWatchSource;
}

/** A batch from a location's watch, with the projects that hold the location (each once). */
export type LocationWatchListener = (
  location: Location,
  projectIds: readonly string[],
  event: WatchEvent,
  /** Present only for a batch of the extra external-worktree watch (paths relative to it). */
  worktreePath?: string,
) => void;

export interface LocationManagerDeps {
  /** Hear every watch batch (wired after construction with {@link LocationManager.setListener} too). */
  onWatch?: LocationWatchListener;
  /** A location's last holder left (its watches are being ended): drop anything cached for it. */
  onReleased?: (location: Location) => void;
}

interface LiveSub {
  source: LocationWatchSource;
  sub: WatchSubscription;
}

interface ExtraSub extends LiveSub {
  path: string;
}

interface Entry {
  readonly key: string;
  readonly location: Location;
  readonly holders: Map<string, LocationHolder>;
  primary: LiveSub | null;
  /** A primary subscribe is in flight (a repeated hold does not start a second). */
  primaryPending: boolean;
  /** The attempt in flight is through a rooted source. */
  pendingRooted: boolean;
  /** Bumped by every primary attempt and by the end of the entry; a stale attempt compares it. */
  primarySeq: number;
  extra: ExtraSub | null;
  /** Bumped by every selection change, hand-off and end; a stale extra subscribe compares it. */
  extraSeq: number;
}

/** Strip a trailing slash (except a bare `/`), for stable path comparison. */
function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** Whether `path` is neither `base` nor nested under it (both normalized). */
function isExternalPath(path: string, base: string): boolean {
  return path !== base && !path.startsWith(`${base}/`);
}

/**
 * The map key of a location: its persisted `locationKey` when the root is a valid canonical root, else the host and
 * the trailing-slash-stripped root as given (a root that is not absolute still gets exactly one watch per value).
 */
export function locationMapKey(location: Location): string {
  try {
    return locationKey(location.hostId, location.root);
  } catch {
    return `${location.hostId}${LOCATION_KEY_SEPARATOR}${stripTrailingSlash(location.root)}`;
  }
}

async function end(live: LiveSub | null): Promise<void> {
  if (!live) return;
  try {
    await live.sub.unsubscribe();
  } catch {
    /* best-effort teardown */
  }
}

export class LocationManager {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly deps: LocationManagerDeps = {}) {}

  /** Install (or replace) the watch listener after construction. */
  setListener(onWatch: LocationWatchListener): void {
    this.deps.onWatch = onWatch;
  }

  /**
   * Add `holder` to `location`'s holders. The first holder starts the location's primary watch; a holder already
   * holding is one reference (no second watch). Any hold, a repeated one included, starts the primary through THIS
   * holder's source when the location has no live and no in-flight primary: that is how a failed subscribe or a failed
   * hand-off is retried (the holder's next edge into connected holds again). Resolves once a primary subscribe this
   * call started has settled; never rejects (a watch is best-effort, as it always was).
   */
  hold(location: Location, holder: LocationHolder): Promise<void> {
    const key = locationMapKey(location);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        key,
        location: { hostId: location.hostId, root: stripTrailingSlash(location.root) },
        holders: new Map(),
        primary: null,
        primaryPending: false,
        pendingRooted: false,
        primarySeq: 0,
        extra: null,
        extraSeq: 0,
      };
      this.entries.set(key, entry);
    }
    const prev = entry.holders.get(holder.id);
    entry.holders.set(holder.id, holder);
    if (prev && prev.source !== holder.source) {
      // The same holder came back with another source: whatever its old source carried moves, and a location left
      // with no primary is retried through the new source.
      const e = entry;
      void this.handOff(e).then(() => {
        if (this.current(e) && !e.primary && !e.primaryPending) return this.startPrimary(e, holder);
      });
      return Promise.resolve();
    }
    // A full source (a session's provider: working tree, git state and `.beads`) takes over a location whose primary
    // is (or is being) subscribed through a rooted one (a panel hold: working tree only), or the home it also is would
    // have no git-state or beads signals for as long as the panel holds it.
    if (!holder.source.rooted && this.primaryIsRooted(entry)) return this.startPrimary(entry, holder);
    if (entry.primary || entry.primaryPending) return Promise.resolve();
    return this.startPrimary(entry, holder);
  }

  /**
   * Remove `holderId` from `location`'s holders (a no-op when it does not hold it). The last holder ends the
   * location's primary and extra watches; otherwise a watch carried by the leaving holder's source is handed off.
   */
  async release(location: Location, holderId: string): Promise<void> {
    const entry = this.entries.get(locationMapKey(location));
    if (!entry || !entry.holders.delete(holderId)) return;
    if (entry.holders.size === 0) {
      await this.endEntry(entry);
      return;
    }
    await this.handOff(entry);
  }

  /** End every location's watches (quit). */
  async releaseAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.endEntry(entry)));
  }

  /**
   * The selected worktree of `location` (the renderer's selection, through `watch:set-active-worktree`). Establishes
   * at most ONE extra watch for the location, rooted at `worktreePath`, iff it is external to the location root and
   * not too broad (`/`, the home directory of a local location, an ancestor of the root). Any other value, including
   * null, ends the extra watch. The same target is a no-op; a location that is not live establishes nothing (a later
   * call once it is live re-evaluates from scratch). A newer call supersedes one still subscribing.
   */
  async setActiveWorktree(location: Location, worktreePath: string | null): Promise<void> {
    const entry = this.entries.get(locationMapKey(location));
    if (!entry) return;
    const target = worktreePath ? stripTrailingSlash(worktreePath) : null;
    if ((entry.extra?.path ?? null) === target) return;
    const seq = ++entry.extraSeq;
    const old = entry.extra;
    entry.extra = null;
    await end(old);
    if (target === null) return;
    const base = entry.location.root;
    if (!isExternalPath(target, base)) return; // the root or nested under it: the primary watch covers it
    const home = entry.location.hostId === LOCAL_HOST_ID ? stripTrailingSlash(homedir()) : null;
    // A selection can be any directory (an agent tab's): never watch `/`, home, or an ancestor of the root.
    if (isTooBroadDirectory(target, base, home)) return;
    await this.startExtra(entry, target, seq);
  }

  /** Live primary watches (test seam: N locations => N). */
  watchCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.primary) n += 1;
    return n;
  }

  /** Live extra worktree watches (test seam: at most one per location). */
  worktreeWatchCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.extra) n += 1;
    return n;
  }

  /** Whether `location` has a holder. */
  isLive(location: Location): boolean {
    return this.entries.has(locationMapKey(location));
  }

  /** The holder ids of `location`, in the order they first held it. */
  holdersOf(location: Location): string[] {
    return [...(this.entries.get(locationMapKey(location))?.holders.keys() ?? [])];
  }

  /** The extra watch's worktree of `location`, or null. */
  activeWorktreeOf(location: Location): string | null {
    return this.entries.get(locationMapKey(location))?.extra?.path ?? null;
  }

  // ---- Internals ---------------------------------------------------------------------------------------------------

  /** The holder whose source carries the watches: the first holder with a full source, else the first holder. */
  private owner(entry: Entry): LocationHolder | undefined {
    for (const h of entry.holders.values()) if (!h.source.rooted) return h;
    return entry.holders.values().next().value;
  }

  /** Whether the location's live primary, or the attempt in flight, is through a rooted source. */
  private primaryIsRooted(entry: Entry): boolean {
    if (entry.primary) return entry.primary.source.rooted === true;
    return entry.primaryPending && entry.pendingRooted;
  }

  /** Whether `location`'s live primary watch is through a full source (test seam). */
  primaryIsFull(location: Location): boolean | null {
    const primary = this.entries.get(locationMapKey(location))?.primary;
    return primary ? !primary.source.rooted : null;
  }

  private isHolderSource(entry: Entry, source: LocationWatchSource): boolean {
    for (const h of entry.holders.values()) if (h.source === source) return true;
    return false;
  }

  private current(entry: Entry): boolean {
    return this.entries.get(entry.key) === entry;
  }

  private emit(entry: Entry, event: WatchEvent, worktreePath?: string): void {
    if (!this.current(entry)) return; // a late batch of an ended location
    const projectIds: string[] = [];
    for (const h of entry.holders.values()) if (!projectIds.includes(h.projectId)) projectIds.push(h.projectId);
    if (projectIds.length === 0) return;
    this.deps.onWatch?.(entry.location, projectIds, event, worktreePath);
  }

  /**
   * Subscribe the primary watch through `via` (default: the current owner); on success it replaces (and ends) any
   * previous one.
   */
  private async startPrimary(entry: Entry, via: LocationHolder | undefined = this.owner(entry)): Promise<void> {
    const owner = via;
    if (!owner) return;
    const seq = ++entry.primarySeq;
    entry.primaryPending = true;
    entry.pendingRooted = owner.source.rooted === true;
    let sub: WatchSubscription;
    try {
      sub = await owner.source.subscribeWatch(['.'], (event) => this.emit(entry, event));
    } catch {
      // Best-effort: a source that cannot subscribe (e.g. dropped mid-provision) leaves the location with no primary
      // and nothing in flight, so the next hold() by any holder (SessionManager holds again on every edge into
      // connected) starts a new attempt. Nothing retries on a timer.
      if (entry.primarySeq === seq) entry.primaryPending = false;
      return;
    }
    // The location ended, a newer attempt superseded this one, or its holder left while it was in flight.
    if (!this.current(entry) || entry.primarySeq !== seq || !this.isHolderSource(entry, owner.source)) {
      void end({ source: owner.source, sub });
      return;
    }
    const old = entry.primary;
    entry.primary = { source: owner.source, sub };
    entry.primaryPending = false;
    await end(old);
  }

  private async startExtra(entry: Entry, path: string, seq: number): Promise<void> {
    const owner = this.owner(entry);
    if (!owner) return;
    let sub: WatchSubscription;
    try {
      sub = await owner.source.subscribeWorktreeWatch(path, (event) => this.emit(entry, event, path));
    } catch {
      return; // best-effort: the next selection call re-attempts it
    }
    if (!this.current(entry) || entry.extraSeq !== seq || !this.isHolderSource(entry, owner.source)) {
      void end({ source: owner.source, sub });
      return;
    }
    entry.extra = { path, source: owner.source, sub };
  }

  /** Move the watches whose source no longer belongs to any holder onto the current owner. */
  private async handOff(entry: Entry): Promise<void> {
    const primary = entry.primary;
    if (primary && !this.isHolderSource(entry, primary.source)) {
      await this.startPrimary(entry);
      // Could not resubscribe: the old source has left, so its watch goes too. The location is left with no primary
      // and nothing in flight; a remaining holder's next hold() retries it.
      if (entry.primary === primary) {
        entry.primary = null;
        await end(primary);
      }
    } else if (primary && primary.source.rooted && this.owner(entry)?.source.rooted !== true) {
      // A rooted primary while a holder with a full source remains: the full one carries it.
      await this.startPrimary(entry);
    } else if (!primary && entry.primaryPending) {
      // An attempt through the leaving holder is in flight: supersede it through the current owner.
      await this.startPrimary(entry);
    }
    const extra = entry.extra;
    if (extra && !this.isHolderSource(entry, extra.source)) {
      entry.extra = null;
      const seq = ++entry.extraSeq;
      await this.startExtra(entry, extra.path, seq);
      await end(extra);
    }
  }

  private async endEntry(entry: Entry): Promise<void> {
    if (!this.current(entry)) return;
    this.entries.delete(entry.key);
    entry.primarySeq += 1;
    entry.extraSeq += 1;
    entry.primaryPending = false;
    const primary = entry.primary;
    const extra = entry.extra;
    entry.primary = null;
    entry.extra = null;
    try {
      this.deps.onReleased?.(entry.location);
    } catch {
      /* a cache drop never fails a teardown */
    }
    await Promise.all([end(primary), end(extra)]);
  }
}

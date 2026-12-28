/**
 * SessionManager — owns one live WorkspaceProvider per project plus which
 * project is active. Every live session is fully live (background-live): there
 * is no warm/hot distinction and no `suspend()`/`resume()`. `activate()` only
 * records which project the panels render; backgrounded sessions keep receiving
 * watch events and serving reads. A session ends only by explicit `close()` or
 * idle age-out (separate proposal).
 *
 * Session-held location: a session no longer owns a watch of its
 * own. It HOLDS its project's home location (`homeLocation`: host and root) in
 * the `LocationManager`, which keeps one primary watch per live location shared
 * by every holder (two projects on one root: one watch, each project hears it),
 * plus at most one extra external-worktree watch per location. The hold is taken
 * on the edge into `connected` and released on BOTH the status->disconnected/
 * failed edge AND on eviction (and by `closeAll`), because a plain `disconnect()`
 * keeps the session in the map and does NOT fire `onEviction` (the CLAUDE.md
 * symmetric-teardown trap). The released location's watches end with its last
 * holder.
 *
 * Panel location: a connected session also holds the location its
 * project's panels show when that is not its home (`holdPanelLocation`, an agent
 * tab's directory followed by the panels, or an explicit pin), so that location
 * is watched too. It is held under its own holder id, through the session that
 * reaches its host: the home session for a location on the home's host (released
 * on EXACTLY the home's teardown edges: one `releaseHome` releases both), the
 * project's attachment to that host for a location on another (released on that
 * attachment's own edges, `releasePanelThrough`, never the home's). Either is
 * released when the panels show the home again. A panel location too broad to
 * watch (`tooBroadToWatch`: `/`, a home directory, an ancestor of a project
 * folder on that host) is held READ-ONLY: the hold starts no watch.
 *
 * A LOCAL session also owns its terminal callback socket (`deps.callback`),
 * on exactly the watch's lifecycle: started on the edge into `connected`,
 * stopped on the edge into `disconnected`/`failed` AND on eviction/`closeAll`.
 *
 * Terminal scopes (step 4): the session map is keyed by a TERMINAL SCOPE id
 * (`@shared/hostProject/scope`). A project's HOME scope id is its project id, so every session that existed before
 * is keyed exactly as before and behaves exactly as before. A project attached to ANOTHER host (`attach`, for a
 * window there) is a second session of the SAME provider class, built with the real project id (its mux view,
 * callback bind and status projection all mean "project P on this host") and keyed `projectId NUL hostId`. Such an
 * attachment goes through the same funnel (status wired before connect, eviction, closeAll) but holds no location
 * and serves no local callback socket: a watch there comes only from a panel location held through it, and a
 * LOCAL attachment's terminals carry no callback variables (stated limit; a remote one binds on its host's helper). `listOpen()` lists only home sessions (every caller that
 * means a project); `listScopes()` lists every session.
 */
import { homedir } from 'node:os';
import { LOCAL_HOST_ID, type Location } from '@shared/hostProject/keys';
import { isTooBroadWatchRoot } from '@shared/paths/directoryFloor';
import {
  describeScopeId,
  isHomeScopeId,
  parseTerminalScopeId,
  scopeProjectId,
  terminalScopeId,
  type TerminalScopeId,
} from '@shared/hostProject/scope';
import type { ConnectionSpec, ConnectionStatus, WatchEvent, WorkspaceProvider } from './types';
import type { ProviderRegistry } from './registry';
import { LocationManager, locationMapKey } from '../locations/locationManager';
import type { LocationWatchSource } from '../locations/types';

/**
 * The `ConnectionStatus.detail` of the final `disconnected` a session gets when it is closed because its project's
 * connection was edited (`projects:update`): the session is gone, and the next open uses the new connection.
 */
export const CONNECTION_EDITED_DETAIL = 'the connection was edited (reconnect to use it)';

export interface SessionManagerDeps {
  /** Resolve a project's connection spec (defaults to the SQLite project store). */
  loadSpec: (projectId: string) => ConnectionSpec | null;
  /** Persist the active project id (defaults to the SQLite project store). */
  persistActive: (projectId: string | null) => void;
  /**
   * Forward a provider's connection status to the renderer. Wired in open()
   * BEFORE connect so the first connecting/connected transition is delivered.
   */
  onStatus?: (projectId: string, status: ConnectionStatus) => void;
  /**
   * Forward a live session's watch events to the renderer, tagged with the
   * originating projectId. The session lifecycle owns one watch per live
   * session; this delivers its events (the renderer no longer drives
   * watch.subscribe from its activeId effect). `worktreePath` is present only
   * for an event from the EXTRA active-external-worktree watch (see
   * `setActiveWorktree`) — absent (undefined) for the primary watch's events,
   * exactly as before this parameter was added. `location` is the location the
   * batch was watched at (the project's home); one batch of a location held by
   * several projects is delivered once to each of them.
   */
  onWatch?: (projectId: string, event: WatchEvent, worktreePath?: string, location?: Location) => void;
  /**
   * The home location of a project (its host id and root). Production resolves
   * the remote host's `agent_cockpit_hosts` id; the default names a remote host
   * by `user@host:port` (tests).
   */
  homeLocation?: (projectId: string, spec: ConnectionSpec) => Location;
  /** The location owner (default: a private one). */
  locations?: LocationManager;
  /**
   * Clock for the per-session activity tracker (injected for testable idle
   * aging-out). Defaults to `Date.now`.
   */
  now?: () => number;
  /**
   * Terminal callback socket lifecycle for LOCAL sessions (remote projects'
   * socket is served by their helper). Optional: absent means no callback socket.
   */
  callback?: SessionCallbackLifecycle;
  /**
   * The connection spec of `projectId` attached to `hostId`, a host other than its home: the host's typed
   * address and `directory` as the root. Null when the host has no address main knows. Absent: no attachment can be
   * made (tests that never attach).
   */
  scopeSpec?: (projectId: string, hostId: string, directory: string) => ConnectionSpec | null;
  /**
   * The folder of every project on `hostId` (the project store's): a panel location that contains one of them is
   * too broad to watch. Absent: only the folders this manager knows (every held home).
   */
  projectRootsOn?: (hostId: string) => readonly string[];
  /** The home directory on the app's own host (default: `os.homedir()`; injected for tests). */
  localHome?: () => string | null;
}

/**
 * Start/stop of a local session's callback socket (the CallbackBroker). Both
 * calls are idempotent and must not throw; `start` is only ever made for a
 * `local` session, `stop` may be made for any.
 */
export interface SessionCallbackLifecycle {
  start(projectId: string): Promise<void>;
  stop(projectId: string): Promise<void>;
}

/** The home location of a spec when no resolver is given: `local`, or `user@host:port` for a remote host. */
export function defaultHomeLocation(_projectId: string, spec: ConnectionSpec): Location {
  return spec.kind === 'local'
    ? { hostId: LOCAL_HOST_ID, root: spec.rootPath }
    : { hostId: `${spec.user}@${spec.host}:${String(spec.port)}`, root: spec.remotePath };
}

/** The holder id of a project's session in the LocationManager. */
function sessionHolderId(projectId: string): string {
  return `session:${projectId}`;
}

/** The holder id of a project's panels (a shown location that is not the home). */
function panelHolderId(projectId: string): string {
  return `panel:${projectId}`;
}

/**
 * The watch source of a location that is not the provider's own root: its primary watch is the provider's watch
 * rooted at that directory (`subscribeWorktreeWatch`: paths relative to it, working tree only, exactly the coverage
 * the ad-hoc directory had before panel holds through the home's extra watch).
 */
function rootedSource(provider: WorkspaceProvider, root: string): LocationWatchSource {
  return {
    rooted: true,
    subscribeWatch: (_globs, handler) => provider.subscribeWorktreeWatch(root, handler),
    subscribeWorktreeWatch: (path, handler) => provider.subscribeWorktreeWatch(path, handler),
  };
}

/**
 * The watch source of a panel location too broad to watch (`SessionManager.tooBroadToWatch`): it has NO primary watch
 * to give. A recursive watch of `/`, a home directory or a directory holding a project is a walk of the user's whole
 * tree (on a remote host, on the helper's one worker with no cap), so the provider is never asked: the subscribe is
 * refused here, which the `LocationManager` treats as any source that cannot subscribe (the location has no primary
 * of its own). The location is still held, so the project hears a FULL source's watch of it (another project whose
 * own folder it is) and its selection is accepted. A selected worktree outside it keeps the extra watch, which has
 * the `LocationManager`'s own floor.
 */
function unwatchedSource(provider: WorkspaceProvider): LocationWatchSource {
  return {
    rooted: true,
    subscribeWatch: () => Promise.reject(new Error('too broad a directory to watch')),
    subscribeWorktreeWatch: (path, handler) => provider.subscribeWorktreeWatch(path, handler),
  };
}

/** Thrown when a non-home scope is used where only a project (its home scope) may be. */
export class ScopeNotAProjectError extends Error {
  constructor(id: string) {
    super(`not a project session: ${describeScopeId(id)} is a terminal scope of another host`);
    this.name = 'ScopeNotAProjectError';
  }
}

export class SessionManager {
  /** Live sessions by terminal scope id (a project id for its home, `projectId NUL hostId` for an attachment). */
  private sessions = new Map<string, WorkspaceProvider>();
  /** The scope id of each live provider (a provider's own `projectId` is always the real project id). */
  private scopeByProvider = new WeakMap<WorkspaceProvider, TerminalScopeId>();
  /**
   * What each non-home attachment is (its host and the directory it was first attached with), kept from `attach`
   * until it is closed. Its connection spec is resolved from this again every time a provider is built (a reconnect
   * after a host address edit uses the new address), never cached across a rebuild.
   */
  private scopeTargets = new Map<string, { projectId: string; hostId: string; directory: string }>();
  /** The spec the LIVE provider of each attachment was built with (dropped with the provider). */
  private scopeSpecs = new Map<string, ConnectionSpec>();
  /** Each session's connect still in flight (from `open`), so an attach can wait for the one already running. */
  private connecting = new Map<string, Promise<void>>();
  /** The attaches waiting on a session's connect, rejected when that session is closed or evicted meanwhile. */
  private connectWaiters = new Map<string, Set<(err: Error) => void>>();
  /** Per-session status-subscription disposers, so re-creating a provider
   *  (reconnect) and evicting one (close/failed connect) never leaks listeners. */
  private statusOff = new Map<string, () => void>();
  /**
   * Local sessions disconnected in place (see disconnect()): the provider's own machine stays `connected` because
   * nothing local is "connecting", but its terminals and watch are gone and the renderer was told so. `statusOf`
   * reports this status instead, so every reader (statuses hydrate after a renderer reload, the idle reaper, the
   * agent and callback gates) agrees with what was pushed; open() clears it when it reconnects the session.
   */
  private softDisconnected = new Map<string, ConnectionStatus>();
  private activeId: string | null = null;
  /** Listeners called when a provider is evicted for a project (disconnect/
   *  reconnect/close/failed-connect). The IPC layer uses this to dispose its
   *  termDisposers cache for the pid, ensuring a reconnected provider always
   *  wires fresh subscriptions (fixes D2). */
  private evictionListeners = new Set<(projectId: string) => void>();
  /**
   * Per-session last-activity timestamp (epoch ms), keyed by scope id. Runtime
   * only (not persisted) — it drives idle aging-out (see sessionReaper.ts).
   * Seeded on open() and refreshed via touch(): when a project gains focus and
   * when it loses it (see {@link setActive}). A project's attachments to other
   * hosts share its clock: touching the project touches them too.
   */
  private activityAt = new Map<string, number>();
  /** The location each session holds (taken on `connected`, released on its end), by projectId. */
  private held = new Map<string, Location>();
  /**
   * The panel location each session holds besides its home, with the source it holds it through. `watched` false:
   * held read-only (too broad to watch), through a source that subscribes nothing.
   */
  private panelHeld = new Map<
    string,
    { location: Location; provider: WorkspaceProvider; source: LocationWatchSource; scopeId: string; watched: boolean }
  >();
  private readonly locations: LocationManager;
  /** Per-session last-known connection state, so we only start a watch on the
   *  EDGE into `connected` and only tear down on the edge into a terminal
   *  state — not on every repeated status emission. */
  private lastState = new Map<string, ConnectionStatus['state']>();
  /** A local session's listener start still in flight (see {@link callbackReady}).
   *  Entries never reject and are removed once they settle. */
  private callbackStarts = new Map<string, Promise<void>>();
  private readonly now: () => number;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly deps: SessionManagerDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.locations = deps.locations ?? new LocationManager();
    // One batch of a location reaches every project holding it, each once.
    this.locations.setListener((location, projectIds, event, worktreePath) => {
      for (const projectId of projectIds) this.deps.onWatch?.(projectId, event, worktreePath, location);
    });
  }

  /**
   * Install (or replace) the status listener after construction. SessionManager
   * is a module singleton built before the IPC `send` exists, so the renderer
   * forwarder is wired in here from registerIpc rather than via the constructor.
   * Re-subscribes any already-open sessions and pushes their current status so
   * the renderer gets a value even for sessions opened before the listener set.
   */
  setStatusListener(onStatus: (projectId: string, status: ConnectionStatus) => void): void {
    this.deps.onStatus = onStatus;
    for (const [projectId, provider] of this.sessions) {
      this.unwireStatus(projectId);
      const off = provider.onStatusChange((status) => this.handleStatus(projectId, status));
      this.statusOff.set(projectId, off);
      this.handleStatus(projectId, provider.status());
    }
  }

  /** Install (or replace) the watch-event forwarder after construction (mirrors
   *  setStatusListener: the IPC `send` does not exist at module-singleton build
   *  time). */
  setWatchListener(
    onWatch: (projectId: string, event: WatchEvent, worktreePath?: string, location?: Location) => void,
  ): void {
    this.deps.onWatch = onWatch;
  }

  /**
   * Single funnel for every provider status emission. Forwards to the renderer
   * (onStatus) and drives the session-owned watch lifecycle on state EDGES:
   * start the watch when a session enters `connected`, stop it when it enters
   * `disconnected`/`failed`. Edge-gated via lastState so repeated emissions of
   * the same state do not start duplicate watchers or tear a live one down.
   */
  private handleStatus(projectId: string, status: ConnectionStatus): void {
    const prev = this.lastState.get(projectId);
    this.lastState.set(projectId, status.state);
    this.deps.onStatus?.(projectId, status);
    // A non-home attachment holds no location and serves no local callback socket (see the header); a panel
    // location held through it ends on its own teardown edge.
    if (!isHomeScopeId(projectId)) {
      if (status.state === 'disconnected' || status.state === 'failed') void this.releasePanelThrough(projectId);
      return;
    }
    if (status.state === 'connected') {
      if (prev !== 'connected') {
        void this.holdHome(projectId);
        this.trackCallbackStart(projectId);
      }
    } else if (status.state === 'disconnected' || status.state === 'failed') {
      void this.releaseHome(projectId);
      void this.stopCallback(projectId);
    }
  }

  /** Start a local session's callback socket and remember the start while it runs. */
  private trackCallbackStart(projectId: string): void {
    const start = this.startCallback(projectId);
    this.callbackStarts.set(projectId, start);
    const clear = (): void => {
      if (this.callbackStarts.get(projectId) === start) this.callbackStarts.delete(projectId);
    };
    void start.then(clear, clear);
  }

  /**
   * Resolves once the local callback listener start of `projectId`'s session, if
   * one is in flight, has settled (immediately otherwise); never rejects.
   *
   * Anything that creates a terminal injects the socket path as it stands at
   * that moment, so it must wait for this first. `connected` is reported to the
   * renderer BEFORE the bind completes, and the renderer's terminal IPC resolves
   * the provider with `get()`, not through `open()`: without the wait, a pane
   * created on that edge would read no socket and carry no variables for its
   * whole life. Waiting delays no status event: `onStatus` still fires first,
   * synchronously.
   */
  callbackReady(projectId: string): Promise<void> {
    return this.callbackStarts.get(projectId) ?? Promise.resolve();
  }

  /** Start a LOCAL session's callback socket (best-effort: a project whose socket
   *  cannot be served simply has no callback; it never fails the session). */
  private async startCallback(projectId: string): Promise<void> {
    const provider = this.sessions.get(projectId);
    if (!this.deps.callback || provider?.kind !== 'local') return;
    try {
      await this.deps.callback.start(projectId);
    } catch {
      /* the broker logs its own failures */
    }
  }

  /** Stop a session's callback socket; part of the same symmetric teardown as `stopWatch`. */
  private async stopCallback(projectId: string): Promise<void> {
    try {
      await this.deps.callback?.stop(projectId);
    } catch {
      /* best-effort teardown */
    }
  }

  /**
   * Hold the session's home location, on every edge into `connected`. The
   * LocationManager starts the location's primary watch through this session's
   * provider when it is the first holder; a location another session already
   * holds keeps its one watch, and this project hears it.
   *
   * A session that already holds holds AGAIN (one reference, the holder set
   * dedupes it): that is the retry of a primary watch whose subscribe failed, or
   * whose hand-off to this holder failed. Without it a failed first subscribe
   * stayed unwatched until the session was evicted (the per-session watch it
   * replaced was retried on the next edge because no subscription was recorded).
   */
  private holdHome(projectId: string): Promise<void> {
    const provider = this.sessions.get(projectId);
    if (!provider) return Promise.resolve();
    const held = this.held.get(projectId);
    if (held) return this.locations.hold(held, { id: sessionHolderId(projectId), projectId, source: provider });
    const spec = this.deps.loadSpec(projectId);
    if (!spec) return Promise.resolve();
    let location: Location;
    try {
      location = (this.deps.homeLocation ?? defaultHomeLocation)(projectId, spec);
    } catch {
      return Promise.resolve(); // no host for the spec: no watch, as a failed subscribe always meant
    }
    this.held.set(projectId, location);
    return this.locations.hold(location, { id: sessionHolderId(projectId), projectId, source: provider });
  }

  /**
   * Release the session's home location if held: its primary and extra watches
   * end with the location's LAST holder. One release covers both watches, on
   * every edge it runs on: the status->disconnected/failed edge (`handleStatus`),
   * `notifyEviction` (disconnect/reconnect/close/failed-connect) and `closeAll`
   * (the CLAUDE.md symmetric-teardown invariant). Do NOT split it into two
   * independently-called teardown paths.
   */
  private async releaseHome(projectId: string): Promise<void> {
    // A panel location held through an attachment to another host is that attachment's: the home going
    // down does not end it (it ends on the attachment's own edges, `releasePanelThrough`).
    const held = this.panelHeld.get(projectId);
    const panel = held && held.scopeId === projectId ? held : undefined;
    if (panel) this.panelHeld.delete(projectId);
    const location = this.held.get(projectId);
    this.held.delete(projectId);
    await Promise.all([
      panel ? this.locations.release(panel.location, panelHolderId(projectId)) : undefined,
      location ? this.locations.release(location, sessionHolderId(projectId)) : undefined,
    ]);
  }

  /**
   * The location `projectId`'s panels show (step 4; the renderer sends it on every change and on the project's
   * edge into connected). A location other than the home is held for the project's panels while the session that
   * reaches its host is connected: the home session for a location on the home's host, the project's attachment to
   * that host for another one. Null, the home, a host the project has no connected session on, or a session
   * that is not connected holds nothing and releases a previous one. The new hold is taken BEFORE the old one is
   * released (and synchronously), so a selection sent right after it finds the location live. Released with the home
   * by `releaseHome`, and with the attachment it is held through on that attachment's own teardown edges.
   *
   * A location too broad to watch (`tooBroadToWatch`) is held all the same, READ-ONLY: through a source that gives no
   * primary watch (`panelLocationUnwatched` then answers true). This is the one funnel every route into a panel
   * location's watch passes (a followed terminal's folder, an agent's directory, a pin).
   */
  async holdPanelLocation(projectId: string, location: Location | null): Promise<void> {
    // The record's home when the home session holds nothing (its host may be down while another host is up).
    const home = this.held.get(projectId) ?? (location !== null ? (this.homeLocationOf(projectId) ?? undefined) : undefined);
    let scopeId: string | null = null;
    if (location !== null && home !== undefined && locationMapKey(location) !== locationMapKey(home)) {
      scopeId = location.hostId === home.hostId ? projectId : terminalScopeId(projectId, location.hostId, home.hostId);
    }
    const provider = scopeId === null ? undefined : this.sessions.get(scopeId);
    const wanted =
      scopeId !== null && provider !== undefined && this.lastState.get(scopeId) === 'connected' ? location : null;
    const prev = this.panelHeld.get(projectId);
    // Every route here (a followed terminal's folder, an agent's directory, a pin) passes the one floor, asked again
    // on every hold (a project added under the directory since makes it too broad).
    const watched = wanted !== null && !this.tooBroadToWatch(wanted);
    if (
      prev &&
      wanted &&
      prev.provider === provider &&
      prev.watched === watched &&
      locationMapKey(prev.location) === locationMapKey(wanted)
    ) {
      // Held again: one reference, and a failed subscribe is retried.
      return this.locations.hold(prev.location, { id: panelHolderId(projectId), projectId, source: prev.source });
    }
    let started: Promise<void> = Promise.resolve();
    if (wanted && provider && scopeId !== null) {
      const source = watched ? rootedSource(provider, wanted.root) : unwatchedSource(provider);
      this.panelHeld.set(projectId, { location: wanted, provider, source, scopeId, watched });
      started = this.locations.hold(wanted, { id: panelHolderId(projectId), projectId, source });
    } else {
      this.panelHeld.delete(projectId);
    }
    // The same location held again through another source (its floor verdict changed) keeps its one reference.
    const moved = prev && !(wanted && locationMapKey(prev.location) === locationMapKey(wanted));
    if (prev && moved) await this.locations.release(prev.location, panelHolderId(projectId));
    await started;
  }

  /** Release the panel location of the project of attachment `scopeId` when it is held through that attachment. */
  private async releasePanelThrough(scopeId: string): Promise<void> {
    const projectId = scopeProjectId(scopeId);
    const panel = this.panelHeld.get(projectId);
    if (!panel || panel.scopeId !== scopeId) return;
    this.panelHeld.delete(projectId);
    await this.locations.release(panel.location, panelHolderId(projectId));
  }

  /** The panel location `projectId`'s session holds besides its home, or undefined. */
  heldPanelLocation(projectId: string): Location | undefined {
    return this.panelHeld.get(projectId)?.location;
  }

  /**
   * Whether the panel location `projectId` holds is held READ-ONLY: too broad to watch, so the hold started no
   * watch and the panels there change only when they are read again. False when it is watched or nothing is held.
   */
  panelLocationUnwatched(projectId: string): boolean {
    return this.panelHeld.get(projectId)?.watched === false;
  }

  /**
   * Whether a panel location is too broad for a watch of its own (`isTooBroadWatchRoot`): `/`, the home directory
   * (the app's own host; on a remote host, whose home cannot be known, any directory of fewer than three segments),
   * or a directory that contains a project's folder on that host: every held home (each connected project's, the
   * asking project's among them when the location is on its host) and every project the store lists there. A
   * session's OWN home is never asked: it is the folder the user opened.
   */
  private tooBroadToWatch(location: Location): boolean {
    const local = location.hostId === LOCAL_HOST_ID;
    const roots = new Set<string>();
    for (const home of this.held.values()) if (home.hostId === location.hostId) roots.add(home.root);
    try {
      for (const root of this.deps.projectRootsOn?.(location.hostId) ?? []) roots.add(root);
    } catch {
      /* a store failure leaves the folders known here; the other rules do not depend on it */
    }
    const home = local ? (this.deps.localHome ?? homedir)() : null;
    return isTooBroadWatchRoot(location.root, [...roots], { home, homeUnknown: !local });
  }

  /**
   * Tell the session which worktree is currently active for `projectId` — the
   * renderer (`panelDataSync`, following `worktreeStore`'s selection) is the
   * SINGLE driver of this. It is the selection of the project's HOME LOCATION
   * (`LocationManager.setActiveWorktree`): at most ONE extra watch per location,
   * rooted at `worktreePath` IFF it is external to the location root and not too
   * broad; null (or the root, or a nested path) ends it. Two projects on one
   * location share it (the latest selection wins).
   *
   * Same-target calls are a no-op. A call for a session that holds no location
   * (not live, not yet connected, unknown project) establishes nothing; a LATER
   * call once it is live re-evaluates from scratch — the renderer re-sends it
   * (`panelDataSync`'s transition diff does on the connect-triggered reload).
   */
  async setActiveWorktree(projectId: string, worktreePath: string | null): Promise<void> {
    const location = this.held.get(projectId);
    if (!location) return;
    await this.locations.setActiveWorktree(location, worktreePath);
  }

  /** The location `projectId`'s session holds right now (its home while connected), or undefined. */
  heldLocation(projectId: string): Location | undefined {
    return this.held.get(projectId);
  }

  /**
   * The home location of a project's record (whether or not it is open), or
   * null when no record resolves.
   */
  homeLocationOf(projectId: string): Location | null {
    const held = this.held.get(projectId);
    if (held) return held;
    const spec = this.deps.loadSpec(projectId);
    if (!spec) return null;
    try {
      return (this.deps.homeLocation ?? defaultHomeLocation)(projectId, spec);
    } catch {
      return null;
    }
  }

  /** The location owner (location-addressed watch selection in IPC). */
  locationManager(): LocationManager {
    return this.locations;
  }

  /** Number of live PRIMARY watch subscriptions — one per live location (NFR1
   *  test seam: N projects on N roots => N; two projects on one root => 1). */
  watchSubCount(): number {
    return this.locations.watchCount();
  }

  /** Number of live EXTRA active-worktree watch subscriptions — at most one per
   *  live location (test seam, mirrors `watchSubCount`). */
  worktreeWatchSubCount(): number {
    return this.locations.worktreeWatchCount();
  }

  /**
   * Subscribe to provider eviction events. Called immediately before a provider
   * is evicted (disconnected and removed from the session map). The IPC layer
   * uses this to dispose its per-pid termDisposers cache so a reconnected
   * provider always wires fresh subscriptions (D2).
   * Returns an unsubscribe function.
   */
  onEviction(listener: (projectId: string) => void): () => void {
    this.evictionListeners.add(listener);
    return () => this.evictionListeners.delete(listener);
  }

  /** Drop a session's status subscription if present. */
  private unwireStatus(projectId: string): void {
    const off = this.statusOff.get(projectId);
    if (off) {
      off();
      this.statusOff.delete(projectId);
    }
  }

  /** Notify all eviction listeners for a project. Also releases the session's
   *  location: close()/reconnect()/failed-connect evict but a plain disconnect()
   *  does not, so the hold is released on BOTH eviction (here) and the
   *  status->disconnected/failed edge (handleStatus) — the CLAUDE.md
   *  symmetric-teardown invariant. */
  private notifyEviction(projectId: string): void {
    this.softDisconnected.delete(projectId);
    this.scopeSpecs.delete(projectId); // an attachment's next provider resolves its spec again
    void this.releaseHome(projectId);
    if (!isHomeScopeId(projectId)) void this.releasePanelThrough(projectId);
    if (isHomeScopeId(projectId)) void this.stopCallback(projectId);
    this.lastState.delete(projectId);
    for (const l of this.evictionListeners) l(projectId);
  }

  /** Create (if needed) and connect a project's provider without activating it. */
  async open(projectId: string): Promise<WorkspaceProvider> {
    const existing = this.sessions.get(projectId);
    if (existing) {
      // A local session that was disconnected in place (see disconnect()) still reports `connected` itself,
      // but its resources are gone and the renderer was told it ended: bring it back and say so.
      if (this.softDisconnected.has(projectId)) {
        // Cleared only once connect() succeeded: a failed one leaves the session as disconnected as the renderer
        // was last told (statusOf and the pushed status must not disagree).
        await this.boundedConnect(projectId, existing.connect());
        // A session closed (and maybe replaced) while it reconnected is not reported over its successor.
        if (this.sessions.get(projectId) === existing) {
          this.softDisconnected.delete(projectId);
          this.handleStatus(projectId, existing.status());
        }
      }
      // A caller that raced the first open() must not get the session before its
      // socket is bound either (see the end of this method).
      await this.callbackReady(projectId);
      return existing;
    }
    const spec = this.specOf(projectId);
    if (!spec) throw new Error(`no project/connection spec for '${describeScopeId(projectId)}'`);
    // The provider is always built with the REAL project id: an attachment is "project P on this host", and serves
    // no terminal callback (`ProviderInput.attachment`).
    const home = isHomeScopeId(projectId);
    const provider = this.registry.create({
      projectId: scopeProjectId(projectId),
      spec,
      ...(home ? {} : { attachment: true }),
    });
    if (!home) this.scopeSpecs.set(projectId, spec);
    this.sessions.set(projectId, provider);
    this.scopeByProvider.set(provider, projectId as TerminalScopeId);
    // Seed the activity clock so a freshly-opened session has a baseline (no
    // separate openedAt) and is not immediately reapable as "idle since 0".
    this.touch(projectId);
    // Subscribe to status BEFORE connect so the first connecting->connected
    // transition is delivered (the prior wire-after-connect ordering dropped it,
    // leaving the UI stuck on 'disconnected'). Replace any prior subscription.
    this.unwireStatus(projectId);
    // Always wire the status funnel (even when no renderer onStatus is set yet),
    // because handleStatus also drives the session-owned watch lifecycle.
    const off = provider.onStatusChange((status) => this.handleStatus(projectId, status));
    this.statusOff.set(projectId, off);
    // Push the current status immediately so the renderer has a value even if no
    // further transition occurs before it subscribes, and so a provider that is
    // already connected (local short-circuit) starts its watch.
    this.handleStatus(projectId, provider.status());
    try {
      await this.boundedConnect(projectId, provider.connect());
    } catch (err) {
      // A failed connect must NOT leave a dead provider cached: otherwise the
      // next open()/activate() (e.g. the Reconnect button) returns the
      // never-connected instance via the `existing` short-circuit and silently
      // does nothing. Evict so a retry rebuilds and reconnects with the current
      // spec (and re-runs remote helper provisioning).
      // Only while the map still holds THIS provider: a connect that settles after its session was closed
      // (an address edit, a reconnect) must not evict, unwire or report the session that replaced it.
      if (this.sessions.get(projectId) === provider) {
        this.notifyEviction(projectId);
        this.sessions.delete(projectId);
        this.unwireStatus(projectId);
      }
      try {
        await provider.disconnect();
      } catch {
        /* best-effort cleanup of a partially-connected provider */
      }
      throw err;
    }
    // Every live session is fully live (no warm/hot distinction). The watch is
    // started by handleStatus when the provider reaches `connected`.
    //
    // A local session's callback socket is bound BEFORE the session is handed
    // out: its terminals inject the socket path at creation, and the first
    // terminal created right after `open()` resolves (a restored tab) would
    // otherwise race the bind and start without the variables, for the whole
    // life of its pane. The start never rejects.
    // (IPC paths that do not go through open() wait on callbackReady() themselves.)
    await this.callbackReady(projectId);
    return provider;
  }

  /**
   * Wait for the connect `inFlight` of session `id`, but no longer than the session lives: a close or eviction of
   * the session rejects the wait (a connect that never settles after its session was closed must not hold an attach,
   * and so a `windows:create`, forever).
   */
  private waitForConnect(id: string, inFlight: Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let waiters = this.connectWaiters.get(id);
      if (!waiters) this.connectWaiters.set(id, (waiters = new Set()));
      const set = waiters;
      const done = (): void => {
        set.delete(onEnd);
        if (set.size === 0 && this.connectWaiters.get(id) === set) this.connectWaiters.delete(id);
      };
      const onEnd = (err: Error): void => {
        done();
        reject(err);
      };
      set.add(onEnd);
      inFlight.then(
        () => {
          done();
          resolve();
        },
        (err: unknown) => {
          done();
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  /**
   * Run a session's connect as the one in flight. An attachment's is also bounded by the session's life: a close
   * (or eviction) while it connects ends the wait even if the provider's connect never settles, so the attach that
   * opened it is not held forever. A home session's connect is awaited as it always was (its own timeouts end it, and
   * a connect that settles after a close reports its own outcome).
   */
  private boundedConnect(id: string, connect: Promise<void>): Promise<void> {
    const tracked = this.track(id, connect);
    return isHomeScopeId(id) ? tracked : this.waitForConnect(id, tracked);
  }

  /** Reject every attach waiting on session `id`'s connect: the session was closed or evicted. */
  private endConnectWaits(id: string): void {
    const waiters = this.connectWaiters.get(id);
    if (!waiters) return;
    this.connectWaiters.delete(id);
    const err = new Error(`${describeScopeId(id)} was closed while it connected`);
    for (const reject of [...waiters]) reject(err);
  }

  /** Remember `connect` as the session's connect in flight until it settles (see {@link attach}). */
  private track(id: string, connect: Promise<void>): Promise<void> {
    this.connecting.set(id, connect);
    const clear = (): void => {
      if (this.connecting.get(id) === connect) this.connecting.delete(id);
    };
    connect.then(clear, clear);
    return connect;
  }

  /**
   * Record `projectId` as the active project (the slice the panels render and
   * the default target for omitted-projectId reads). Backgrounded sessions stay
   * fully live — there is no suspend/resume.
   *
   * Selecting a project connects it as `connect` does: a cached session whose own machine reports it dropped
   * (`disconnected` or `failed`: a host connection lost, a remote the user disconnected) is rebuilt, ONE attempt per
   * selection. `open()` alone would hand that dead session back as it is, and the project would stay down while the
   * user looks at it. A session still connecting, or `reconnecting`, is left to its own connect.
   */
  async activate(projectId: string): Promise<WorkspaceProvider> {
    if (!isHomeScopeId(projectId)) throw new ScopeNotAProjectError(projectId);
    const provider = await this.connect(projectId);
    // A session closed while it connected (an address edit, a project edit) is not made active: the caller would
    // hold a provider no longer in the map, and a restore would reconnect what the close meant to stop.
    if (this.sessions.get(projectId) !== provider) {
      throw new Error(`the session of '${projectId}' was closed while it connected`);
    }
    this.setActive(projectId);
    return provider;
  }

  /**
   * Make `projectId` the active project (persisted). The project that stops being active is touched: it was in use
   * until now (the reaper never ages the active project out), so its idle time, and its attachments', counts from
   * here and not from when it was last focused.
   */
  private setActive(projectId: string): void {
    const previous = this.activeId;
    if (previous !== null && previous !== projectId) this.touch(previous);
    this.activeId = projectId;
    this.deps.persistActive(projectId);
  }

  /**
   * Navigate to a project WITHOUT waiting for its connection (`nav:set`): it is the active project
   * (and persisted) at once, and its session connects in the background exactly as `activate` connects it (a
   * connected session is left as it is; a dropped one is rebuilt, once). The returned promise settles with that
   * connect; a failure is the project's own status (`failed`), never a refused switch.
   */
  navigate(projectId: string): Promise<void> {
    if (!isHomeScopeId(projectId)) throw new ScopeNotAProjectError(projectId);
    this.setActive(projectId);
    return this.connect(projectId).then(() => undefined);
  }

  get(projectId: string): WorkspaceProvider | undefined {
    return this.sessions.get(projectId);
  }

  /**
   * Per-session connection status — the ConnectionMachine-backed truth via the
   * provider. The idle reaper reads this (never a renderer store) so
   * connection state stays single-owner (CLAUDE.md). Undefined if no session.
   */
  statusOf(projectId: string): ConnectionStatus | undefined {
    return this.softDisconnected.get(projectId) ?? this.sessions.get(projectId)?.status();
  }

  /**
   * Record activity for a session (focus, leaving focus, or the seed on open). A project's touch is also its live
   * attachments' to other hosts: they hold its windows and are in use whenever the project is, so an attachment of a
   * project used a minute ago is not aged out by an older clock of its own.
   */
  touch(projectId: string): void {
    const at = this.now();
    this.activityAt.set(projectId, at);
    if (isHomeScopeId(projectId)) for (const id of this.attachmentsOf(projectId)) this.activityAt.set(id, at);
  }

  /** Last-activity timestamp (epoch ms) for a session, or undefined if none. */
  activityOf(projectId: string): number | undefined {
    return this.activityAt.get(projectId);
  }

  activeProjectId(): string | null {
    return this.activeId;
  }

  /** The live HOME sessions (one per open project): every caller that means a project. */
  listOpen(): string[] {
    return [...this.sessions.keys()].filter(isHomeScopeId);
  }

  /** Every live session's scope id: home sessions and attachments to other hosts. */
  listScopes(): TerminalScopeId[] {
    return [...this.sessions.keys()] as TerminalScopeId[];
  }

  /** The live attachments of `projectId` to hosts other than its home. */
  attachmentsOf(projectId: string): TerminalScopeId[] {
    return this.listScopes().filter((id) => {
      const parsed = parseTerminalScopeId(id);
      return parsed !== null && parsed.hostId !== null && parsed.projectId === projectId;
    });
  }

  /** The scope id a live provider was opened under (its project id for a home session); undefined when not live. */
  scopeOf(provider: WorkspaceProvider): TerminalScopeId | undefined {
    return this.scopeByProvider.get(provider);
  }

  /** The spec the live provider of an attachment to another host was built with (address, directory); else undefined. */
  attachmentSpec(id: string): ConnectionSpec | undefined {
    return isHomeScopeId(id) ? undefined : this.scopeSpecs.get(id);
  }

  /**
   * Set how an attachment's spec is built (production wires it once the hosts service exists; a test may pass
   * `scopeSpec` to the constructor instead).
   */
  setScopeSpec(scopeSpec: NonNullable<SessionManagerDeps['scopeSpec']>): void {
    this.scopeSpecFn = scopeSpec;
  }
  private scopeSpecFn: SessionManagerDeps['scopeSpec'] | undefined;

  /**
   * The connection spec of a scope: the project's record for a home scope; for another host, the spec built NOW from
   * the attachment's host and directory (so a host whose address was edited is reached at its new address).
   */
  private specOf(id: string): ConnectionSpec | null {
    if (isHomeScopeId(id)) return this.deps.loadSpec(id);
    const target = this.scopeTargets.get(id);
    if (!target) return null;
    return (this.scopeSpecFn ?? this.deps.scopeSpec)?.(target.projectId, target.hostId, target.directory) ?? null;
  }

  /** The scope id of `projectId` on `hostId` (its project id at the home host); null when the project has no home. */
  scopeIdOf(projectId: string, hostId: string): TerminalScopeId | null {
    const home = this.homeLocationOf(projectId);
    if (!home) return null;
    return terminalScopeId(projectId, hostId, home.hostId);
  }

  /**
   * Attach `projectId` to `hostId` and connect it there, WITHOUT making anything active (a window on that
   * host needs it). The home host is the project's own session (`connect`). Another host gets an attachment built
   * from `scopeSpec(projectId, hostId, directory)`; an attachment that already exists keeps the directory it was
   * made with (`directory` only seeds a new one; its address is resolved again whenever its provider is rebuilt) and
   * is rebuilt only when its own machine reports it dropped, as `connect` does.
   *
   * Resolves to the scope id only once the session is `connected`: a connect already in flight (another attach, a
   * navigation) is waited for, never taken as done, and a session that is not connected afterwards throws. A failed
   * connect throws and caches nothing.
   */
  async attach(projectId: string, hostId: string, directory: string): Promise<TerminalScopeId> {
    const id = this.scopeIdOf(projectId, hostId);
    if (!id) throw new Error(`no project/connection spec for '${projectId}'`);
    if (!isHomeScopeId(id) && !this.sessions.has(id)) {
      const target = this.scopeTargets.get(id) ?? { projectId, hostId, directory };
      const spec = (this.scopeSpecFn ?? this.deps.scopeSpec)?.(projectId, hostId, target.directory) ?? null;
      if (!spec) throw new Error(`no address is known for host ${hostId}`);
      this.scopeTargets.set(id, target);
    }
    try {
      await this.connect(id);
      // open() hands out a session whose first connect is still running: wait for it (and for a later one).
      for (let inFlight = this.connecting.get(id); inFlight; inFlight = this.connecting.get(id)) {
        await this.waitForConnect(id, inFlight);
      }
    } catch (err) {
      // A failed connect caches no session (open() drops it), and so no target: the next attach starts over.
      if (!isHomeScopeId(id) && !this.sessions.has(id)) this.scopeTargets.delete(id);
      throw err;
    }
    const state = this.statusOf(id)?.state ?? 'disconnected';
    if (state !== 'connected') throw new Error(`${describeScopeId(id)} is ${state}, not connected`);
    return id;
  }

  /** Close every live attachment of `projectId` to other hosts (its home session is left as it is). */
  async closeAttachments(projectId: string, detail?: string): Promise<void> {
    await Promise.all(this.attachmentsOf(projectId).map((id) => this.close(id, detail)));
  }

  /**
   * Disconnect a project's provider but KEEP it selected (activeId unchanged).
   * The project remains in the session map in a disconnected state. This is
   * distinct from close(), which evicts the session and clears activeId.
   * Status events propagate via the provider's onStatusChange.
   */
  async disconnect(projectId: string): Promise<void> {
    const p = this.sessions.get(projectId);
    if (!p) return;
    await p.disconnect();
    // A local provider's disconnect() frees its terminals and watch but never leaves `connected`, so nothing
    // would tell the renderer its panes are gone (a plain disconnect evicts nothing). Report the edge
    // ourselves, as reconnect() does; open() reconnects such a session on the next activation.
    // Local sessions only: a remote provider's own machine reports its drop (a remote left in `reconnecting` has no
    // legal edge to `disconnected`, and open() must not revive it with connect() instead of the evicting reconnect()).
    const { state } = p.status();
    if (p.kind === 'local' && state !== 'disconnected' && state !== 'failed') {
      const status: ConnectionStatus = { state: 'disconnected', since: new Date().toISOString() };
      this.softDisconnected.set(projectId, status);
      this.handleStatus(projectId, status);
    }
  }

  /**
   * Evict any cached provider for projectId and reconnect from scratch (re-runs
   * helper provisioning). Keeps activeId = projectId throughout. The provider
   * emits status events during the reconnect sequence (connecting -> connected).
   */
  async reconnect(projectId: string): Promise<WorkspaceProvider> {
    await this.evictForReconnect(projectId);
    // activate() goes through connect() and open(), which (nothing being cached now) create a fresh provider and
    // connect it (re-provisions the remote helper), and records it as the active session.
    return this.activate(projectId);
  }

  /**
   * Connect a project WITHOUT making it the active one (the attention inbox's Connect). A cached session whose
   * own machine reports `disconnected` or `failed` (a remote that dropped, or was disconnected by the user) is
   * evicted and rebuilt, as reconnect() does; any other cached session is returned by open() as it is (a
   * soft-disconnected local one is reconnected there). activeId is never changed.
   */
  async connect(projectId: string): Promise<WorkspaceProvider> {
    const existing = this.sessions.get(projectId);
    // A session whose connect is still running is not "dropped" (a provider may report `disconnected` until its
    // first connect settles): it is waited for, never evicted from under that connect.
    if (existing && !this.softDisconnected.has(projectId) && !this.connecting.has(projectId)) {
      const { state } = existing.status();
      if (state === 'disconnected' || state === 'failed') await this.evictForReconnect(projectId);
    }
    return this.open(projectId);
  }

  /** Drop a cached provider so the next open() builds and connects a fresh one (reconnect and connect). */
  private async evictForReconnect(projectId: string): Promise<void> {
    const existing = this.sessions.get(projectId);
    if (existing) {
      // Eviction ends the session, and everything derived from its status has to
      // hear that. The provider cannot be relied on to say so: it is unwired
      // below, and a local one never leaves `connected`. Without this edge the
      // renderer keeps panes that main has just detached.
      const { state } = existing.status();
      if (state !== 'disconnected' && state !== 'failed') {
        this.deps.onStatus?.(projectId, { state: 'disconnected', since: new Date().toISOString() });
      }
      this.notifyEviction(projectId);
      this.sessions.delete(projectId);
      this.connecting.delete(projectId);
      this.endConnectWaits(projectId);
      this.unwireStatus(projectId);
      try {
        await existing.disconnect();
      } catch {
        /* best-effort cleanup */
      }
    }
  }

  /**
   * Disconnect and drop a single session (keeps others intact).
   *
   * `detail` lets a caller annotate the resulting `disconnected` status — the
   * idle reaper passes a distinct aged-out cue so the renderer can tell an
   * automatic age-out apart from a network drop. close() unwires the provider's
   * status forwarder before `disconnect()` (so the provider's own undetailed
   * `disconnected` transition never reaches the renderer); when a detail is
   * given we forward a final annotated `disconnected` status first.
   */
  async close(projectId: string, detail?: string): Promise<void> {
    const p = this.sessions.get(projectId);
    if (!p) return;
    if (detail && this.deps.onStatus) {
      this.deps.onStatus(projectId, { state: 'disconnected', detail, since: new Date().toISOString() });
    }
    this.notifyEviction(projectId);
    this.sessions.delete(projectId);
    this.connecting.delete(projectId);
    this.endConnectWaits(projectId);
    this.scopeTargets.delete(projectId);
    this.activityAt.delete(projectId);
    this.unwireStatus(projectId);
    if (this.activeId === projectId) {
      this.activeId = null;
      this.deps.persistActive(null);
    }
    await p.disconnect();
  }

  async closeAll(): Promise<void> {
    const all = [...this.sessions.entries()];
    this.sessions.clear();
    this.scopeSpecs.clear();
    this.scopeTargets.clear();
    this.connecting.clear();
    for (const id of [...this.connectWaiters.keys()]) this.endConnectWaits(id);
    this.activityAt.clear();
    this.softDisconnected.clear();
    // Started before the first await: the app does not await closeAll() at quit,
    // and this unlinks each callback socket synchronously.
    const callbackStops = all.filter(([id]) => isHomeScopeId(id)).map(([, p]) => this.stopCallback(p.projectId));
    // Every location ends at once, whatever its watches (a location can hold an
    // extra worktree watch with no primary), and NOT one session at a time:
    // releasing in turn would hand a shared location's watch to the next holder
    // and subscribe it again only to end it a moment later.
    this.held.clear();
    this.panelHeld.clear();
    await this.locations.releaseAll();
    await Promise.all(callbackStops);
    this.lastState.clear();
    for (const id of [...this.statusOff.keys()]) this.unwireStatus(id);
    this.activeId = null;
    await Promise.all(all.map(([, p]) => p.disconnect()));
  }
}

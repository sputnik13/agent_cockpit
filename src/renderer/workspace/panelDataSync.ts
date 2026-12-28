/**
 * panelDataSync — the single orchestration module that keeps every live
 * session's per-project panel slices (Changes + Workgraph) AND terminal and
 * agent-tab state current, driven by per-presence connection status +
 * watch events (NOT panel focus or `activeId`).
 *
 * It is initialized exactly once (AppShell), replacing the scattered triggers
 * that previously lived on the `activeId`/connection effects in CockpitWorkspace
 * and the panel-mount `initChangesSync`/`initBeadsSync` wiring.
 *
 * Responsibilities:
 *  - On a project → `connected` (initial connect or reconnect): (re)load that
 *    project's Changes + Beads slices fresh. On → `disconnected`/`failed`: clear
 *    them to an explicit disconnected state AND retire its terminals (the
 *    terminal epoch) and agent tabs. Driven by status, not focus (FR1, FR4) — a backgrounded
 *    project's teardown fires immediately on its own disconnect rather than
 *    being deferred until it's reselected (local_repo_explorer-j4p3): without
 *    this, a project reaped by the idle-timeout session reaper while
 *    backgrounded never observes its own disconnected transition (with the
 *    blocking `projectsStore.activate()`, `activeId` only updates AFTER the
 *    reconnect already succeeded; the non-blocking `navigate()`
 *    changes neither this nor the teardown order), so a component-local, `activeId`-gated teardown effect can
 *    never run for it. On the next `connected` edge the project's terminal epoch is bumped, so the mounted
 *    terminal views acquire fresh entries.
 *  - On a watch event tagged with `projectId`: refresh that project's addressed
 *    slice by category (git-state → re-list worktrees; working-tree → changeset
 *    refresh; beads → graph reload), targeting reads with that `projectId`.
 *  - On an `activeWorktree` selection transition: refresh Changes AND project
 *    the new selection to main via `watch:set-active-worktree` — main has no
 *    other way to learn which worktree is active, and uses it to (de)establish
 *    the lazy, at-most-one-per-project active-external-worktree watch
 *    (`SessionManager.setActiveWorktree`, local_repo_explorer-g1je). This
 *    module owns no watch-subscription state of its own; it only forwards the
 *    selection `worktreeStore` already owns.
 *  - Evict a project's slices when it disappears from `projects.list()` (FR7).
 *
 *  - A location is LIVE while the presence that REACHES it is connected and a project shows it: the project's own
 *    presence for its folder and for any location on that host, its presence on the location's host for a location
 *    on another host (`reachScopeOf`). Each presence's edges load, clear and re-hold only what that presence
 *    reaches; a project's own state (terminals, agent tabs) is still torn down only on its own presence's edges.
 *
 * Connection truth flows only from the main `ConnectionMachine` via
 * the presence store (CLAUDE.md NFR2): this module consumes status, never authors it.
 */
import { useChangesStore } from '@renderer/changes';
import { useBeadsStore } from '@renderer/beads';
import { selectionBase, useWorktreeStore } from '@renderer/worktree/worktreeStore';
import {
  homeKeyOf,
  keyOfLocation,
  locationOfKey,
  reachScopeFor,
  reachScopeOf,
  shownReachable,
  useNavigationStore,
  windowLocationsOf,
} from './navigationStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { agentCockpit, useSessionStore, useProjectsStore } from '@renderer/providerClient';
import { subscribeWatch } from '@renderer/watch/hub';
import { clearAgentProject } from '@renderer/agent/agentStore';
import { agentAwayHost, restoreHarnessTabs, useHarnessStore } from '@renderer/agent/harnessStore';
import { initAttentionSync, useAttentionStore, watchAttention } from '@renderer/agent/attentionStore';
import { initAgentPanesSync, syncAgentPanes, useAgentPanesStore } from '@renderer/agent/agentPanesStore';
import { useTerminalsStore } from '@renderer/terminal/terminalsStore';
import { useMuxTopologyStore } from '@renderer/terminal/muxTopologyStore';
import { useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { useHarnessTabsStore } from './harnessTabsStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { setPanelUnwatched } from './panelWatchStore';
import { useRunHistoryStore } from '../run/runHistoryStore';
import { clearUnifiedSelect } from './unifiedTabNav';
import { useTerminalEpochStore } from '../terminal/terminalEpochStore';
import type { ConnectionState } from '@shared/providers/types';
import type { Location } from '@shared/hostProject/keys';
import { isHomeScopeId, parseTerminalScopeId } from '@shared/hostProject/scope';
import { homeStatusEntries } from '../presence/presence';
import { useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { useTerminalFoldersStore } from '../windows/terminalFoldersStore';

/**
 * Whether a `.beads` watch event concerns the directory the location's workgraph shows. An event from the extra
 * active-external-worktree watch is tagged with that worktree's path and concerns it alone; an untagged one comes
 * from the location's primary watch, which covers its root and everything nested under it, so it concerns the
 * workgraph unless the shown directory is outside that root (then only the tagged watch speaks for it).
 */
function beadsEventIsForSelection(key: string, worktreePath: string | undefined): boolean {
  const base = selectionBase(key);
  if (worktreePath !== undefined) return base !== null && worktreePath.replace(/\/$/, '') === base.replace(/\/$/, '');
  if (base === null) return true;
  const root = locationOfKey(key)?.root ?? useWorktreeStore.getState().byLocation[key]?.worktrees[0]?.path;
  return root !== undefined && (base === root || base.startsWith(root.replace(/\/$/, '') + '/'));
}

/**
 * (Re)load a location's slices. The worktree list's default selection (a cold slice's null -> path transition) is
 * observed by the worktree subscription, which drives the Changes refresh; a slice that already has a selection (a
 * location shown again, or a reconnect that kept it) gets its Changes refreshed here, since no transition fires.
 */
function loadLocation(key: string, resendSelection: (key: string, worktreePath: string | null) => void): void {
  const hadSelection = (useWorktreeStore.getState().byLocation[key]?.activeWorktree ?? null) !== null;
  void useWorktreeStore
    .getState()
    .loadWorktrees(key)
    .then(() => {
      if (!hadSelection) return;
      void useChangesStore.getState().refresh(key);
      // A kept selection fires no transition, but main ended the location's extra (external-worktree) watch when its
      // hold was released: tell main again so the watch resumes.
      resendSelection(key, useWorktreeStore.getState().byLocation[key]?.activeWorktree ?? null);
    });
  void useBeadsStore.getState().load(key);
}

/** Clear a location's slices to the disconnected state (no connected project shows or is at it). */
function clearLocation(key: string): void {
  useWorktreeStore.getState().clearForDisconnect(key);
  useChangesStore.getState().clearForDisconnect(key);
  useBeadsStore.getState().clearForDisconnect(key);
}

/** Evict a location's slices entirely (no listed project shows or is at it). */
function evictLocation(key: string): void {
  useWorktreeStore.getState().evict(key);
  useChangesStore.getState().evict(key);
  useBeadsStore.getState().evict(key);
}

/** Load a project's own (non-location) state fresh on connect/reconnect; its locations are loaded by `syncLocations`. */
function loadProject(projectId: string): void {
  // Terminals retired by a disconnect are re-acquired by their mounted views from here on.
  useTerminalEpochStore.getState().reconnected(projectId);
  // Harness panels: one tab per session the project's helper lists, live or ended, local or remote (a
  // remote helper keeps its sessions across a drop, so a reconnect finds them again). Restoring never
  // activates a tab.
  void restoreHarnessTabs(projectId);
  // And the per-host attention feed (needs-you / running / idle / ended), independent of any mounted view.
  void watchAttention(projectId);
  // And where each session sits in the cockpit mux (a no-op report off the mux or on an older daemon).
  void syncAgentPanes(projectId);
}

/** Tear down a project's own state on disconnect (status terminal): its terminals and agent tabs, so a later
 *  reconnect (whenever the project is next activated) acquires fresh entries rather than stale cached ones. Its
 *  locations are cleared by `syncLocations` once no connected project shows or is at them. Idempotent/safe to call
 *  for a project that never opened a terminal. */
function clearProject(projectId: string): void {
  // Mux terminals: main closed them (and swapped its mux manager); retire the renderer
  // side so the mounted views acquire fresh ones, which open again, once the project is connected.
  useTerminalEpochStore.getState().retire(projectId);
  // Terminal tab lists (mux): kept for the mounted views to
  // reattach, but no longer authoritative until the next load commits.
  useTerminalsStore.getState().clearForDisconnect(projectId);
  useMuxTopologyStore.getState().clearForDisconnect(projectId);
  // A mux start failure recorded while connected is not carried across the drop: the next connection reads again.
  useMuxTopologyStore.getState().clearLoadError(projectId);
  // Harness panels (experimental): main only detaches on the same edge; the hosts keep running.
  // Only the sessions on the project folder's host: a session on another host is that presence's own
  // (agent/agentPresenceSync.ts), and stays while its host is up.
  const here = (agentId: string): boolean => agentAwayHost(projectId, agentId) === null;
  clearAgentProject(projectId, here);
  useAttentionStore.getState().clearForDisconnect(projectId, here);
  useAgentPanesStore.getState().clearForDisconnect(projectId);
  // Last: `here` reads the tabs.
  useHarnessStore.getState().clearForDisconnect(projectId);
}

/** Evict a project's own state entirely (the project was removed); its locations by `syncLocations`. */
function evictProject(projectId: string): void {
  useTerminalsStore.getState().evict(projectId);
  useMuxTopologyStore.getState().evict(projectId);
  useTerminalTabLabelsStore.getState().evict(projectId);
  useHarnessTabsStore.getState().evict(projectId);
  useWorkspaceTabsStore.getState().evict(projectId);
  useRunHistoryStore.getState().evict(projectId);
  clearAgentProject(projectId);
  useAttentionStore.getState().evict(projectId);
  useAgentPanesStore.getState().evict(projectId);
  clearUnifiedSelect(projectId);
  useHarnessStore.getState().evict(projectId);
}

/**
 * Initialize the orchestrator. Idempotent per the subscriptions it owns; returns
 * an unsubscribe that detaches all of them. Call once at app start (AppShell).
 */
export function initPanelDataSync(): () => void {
  // The per-host attention feed's push events (main tags each with its project).
  const offAttention = initAttentionSync();
  const offAgentPanes = initAgentPanesSync();
  // ---- worktree selection → Changes refresh ----
  // The worktree store is the single owner of (worktrees, activeWorktree), per location. A
  // selection change — the initial default from `loadWorktrees`, the user
  // picker, or terminal-cwd follow — must drive a Changes refresh, since
  // `worktreeStore.setWorktree` deliberately does not reach across stores.
  // Subscribe FIRST (before the status seed below can trigger a load) so the
  // initial connect's null→path transition is observed. `changesStore.refresh`
  // reads the active worktree from the worktree store, so the transition alone
  // is enough; a same-selection reload (branch switch) is refreshed explicitly
  // by the git-state watch path instead.
  const prevWorktree = new Map<string, string | null>();
  for (const [key, slice] of Object.entries(useWorktreeStore.getState().byLocation)) {
    prevWorktree.set(key, slice.activeWorktree);
  }
  const offWorktree = useWorktreeStore.subscribe((s) => {
    const seen = new Set<string>();
    for (const [key, slice] of Object.entries(s.byLocation)) {
      seen.add(key);
      const prev = prevWorktree.has(key) ? prevWorktree.get(key)! : null;
      if (prev === slice.activeWorktree) continue;
      prevWorktree.set(key, slice.activeWorktree);
      void useChangesStore.getState().refresh(key);
      // Workgraph follows the same selection. A move to the directory it already shows (the initial
      // null -> primary worktree on connect, which `loadLocation` has already loaded for) reads nothing.
      if ((useBeadsStore.getState().byLocation[key]?.base ?? null) !== selectionBase(key)) {
        void useBeadsStore.getState().load(key);
      }
      projectSelection(key, slice.activeWorktree);
    }
    // Drop bookkeeping for locations whose worktree slice was evicted.
    for (const key of [...prevWorktree.keys()]) {
      if (!seen.has(key)) prevWorktree.delete(key);
    }
  });

  /**
   * Project a location's selection to main on the SAME transition (local_repo_explorer-g1je, by location from step
   * 4): main has no other way to learn which worktree is active, and uses it to (de)establish the lazy, at-most-one
   * active-external-worktree watch of the location. At a home, through each connected project at it (as before step
   * 4; main shares one watch per location); at any other location, by the location (shared by every project showing
   * it). Fires on every transition, including to `null` (clear / evict); a refusal (the location is no longer held)
   * is ignored.
   */
  const projectSelection = (key: string, worktreePath: string | null): void => {
    const { scopes } = useNavigationStore.getState();
    const statuses = useSessionStore.getState().statuses;
    const atHome = Object.values(scopes).filter((sc) => sc.homeKey === key);
    const connected = atHome.filter((sc) => statuses[sc.projectId]?.state === 'connected');
    // A home no connected project is at, shown by a connected project's panels, is told by location (as it is read,
    // `readTargetOf`): its own projects have no session in main. "Connected" for a project that shows a location is
    // the presence that reaches it.
    const shownByConnected = Object.values(scopes).some((sc) => sc.key === key && shownReachable(sc, statuses));
    if (atHome.length > 0 && (connected.length > 0 || !shownByConnected)) {
      // A cleared home (every project at it disconnected) still tells its projects, as before step 4.
      for (const sc of connected.length > 0 ? connected : atHome) {
        void agentCockpit.watch.setActiveWorktree(sc.projectId, worktreePath);
      }
      return;
    }
    const location = locationOfKey(key);
    if (location) void agentCockpit.watch.setActiveWorktreeAt(location, worktreePath).catch(() => undefined);
  };

  // ---- locations: which are loaded, held and cleared ----
  // A location's slices are LIVE while a project shows it or is at it (its home) AND the presence that reaches it is
  // connected: the project's own presence for its home and for a shown location on that host, its presence on the
  // shown location's host otherwise. A location that stops being shown keeps its last data while a project has a
  // window at it whose presence is connected (shown again, it is re-read, with no cold spinner), is cleared to the
  // disconnected state while a listed project still shows or is at it, and is evicted once no listed project does.
  const live = new Set<string>();
  /** Per project: the key of the non-home location main holds for its panels (null: none). */
  const heldPanel = new Map<string, string | null>();
  /**
   * Tell main which non-home location the project's panels show (null: none). Main answers whether it watches it:
   * one too broad to watch is held read-only, which the location chip says (`panelWatchStore`). Only the answer
   * to the hold still in force counts (an earlier hold's answer can arrive after a later one was sent).
   */
  const sendHold = (id: string, panelKey: string | null, location: Location | null): void => {
    heldPanel.set(id, panelKey);
    if (panelKey === null) setPanelUnwatched(id, null);
    void agentCockpit.watch
      .holdPanelLocation(id, location)
      .then((answer) => {
        if (panelKey === null || (heldPanel.get(id) ?? null) !== panelKey) return;
        // (A main that answers nothing about it watches as before.)
        const unwatched = (answer as { unwatched?: boolean } | undefined)?.unwatched === true;
        setPanelUnwatched(id, unwatched ? panelKey : null);
      })
      .catch(() => undefined);
  };
  /** Main released the project's panel hold on a presence edge: nothing is known about it until it is sent again. */
  const forgetHold = (id: string): void => {
    heldPanel.delete(id);
    setPanelUnwatched(id, null);
  };
  const up = (scopeId: string): boolean => useSessionStore.getState().statuses[scopeId]?.state === 'connected';

  const syncLocations = (forced: ReadonlySet<string> = new Set()): void => {
    const { scopes } = useNavigationStore.getState();
    const statuses = useSessionStore.getState().statuses;
    const wanted = new Set<string>();
    for (const sc of Object.values(scopes)) {
      const id = sc.projectId;
      if (sc.homeKey && up(id)) wanted.add(sc.homeKey);
      const reachable = sc.key !== null && shownReachable(sc, statuses);
      if (reachable) wanted.add(sc.key!);
      // The non-home location main holds (watches) for the project's panels, through the presence that reaches it.
      const panelKey = sc.key !== sc.homeKey ? sc.key : null;
      const held = heldPanel.get(id) ?? null;
      if (reachable) {
        // Main holds none after that presence's connect edge (it released it on the disconnect), so only a change
        // is sent.
        if (held !== panelKey) sendHold(id, panelKey, panelKey ? sc.location : null);
      } else if (held !== null && held !== panelKey) {
        // The panels moved off the held location to one nothing reaches now: the old hold is released. (The SAME
        // location whose presence is only on its way keeps its hold: main ends it on that presence's own edges.)
        sendHold(id, null, null);
      }
    }
    for (const key of wanted) {
      if (!live.has(key) || forced.has(key)) {
        live.add(key);
        loadLocation(key, projectSelection);
      }
    }
    const mapped = new Set<string>();
    for (const sc of Object.values(scopes)) {
      if (sc.homeKey) mapped.add(sc.homeKey);
      if (sc.key) mapped.add(sc.key);
    }
    // Where a project has a window (an agent, a terminal on any host) whose presence is connected.
    const windowKeys = new Set<string>();
    for (const sc of Object.values(scopes)) {
      for (const loc of windowLocationsOf(sc.projectId)) {
        if (up(reachScopeFor(sc.projectId, sc.home, loc))) windowKeys.add(keyOfLocation(loc));
      }
    }
    for (const key of [...live]) {
      if (wanted.has(key)) continue;
      live.delete(key);
      if (windowKeys.has(key)) continue; // kept resident, unwatched; re-read when shown again
      if (mapped.has(key)) clearLocation(key);
      else evictLocation(key);
    }
    // Slices of a location no listed project maps and none is live for (a window closed meanwhile): evicted.
    for (const key of Object.keys(useWorktreeStore.getState().byLocation)) {
      if (!live.has(key) && !mapped.has(key) && !windowKeys.has(key)) evictLocation(key);
    }
  };

  // ---- per-presence connection status ----
  // Diff the previous vs current state of every presence on every status change so we act only on EDGES. A
  // project's OWN presence (keyed by its project id): into `connected` -> load the project's own state; into a
  // terminal state -> clear it. ANY presence, the project's own included: into `connected` the locations it reaches
  // are read fresh and main is told again which one the panels show; into a terminal state main released the panel
  // location it held through that presence. A presence on another host never runs a project's own teardown (its
  // terminals are torn down by `windows/scopeStatusStore.ts`, on its own edges).
  const prevState = new Map<string, ConnectionState>();
  // Seed from the current store snapshot so an already-connected session (e.g.
  // cold-boot restore that fired before we subscribed) is loaded once.
  const seeded = useSessionStore.getState().statuses;
  for (const [scopeId, status] of Object.entries(seeded)) prevState.set(scopeId, status.state);
  // A project's own state is loaded only for the project's own presence (never for a presence on another host).
  for (const [projectId, status] of homeStatusEntries(seeded)) {
    if (status.state === 'connected') loadProject(projectId);
  }
  syncLocations();

  const offStatus = useSessionStore.subscribe((s) => {
    const forced = new Set<string>();
    let changed = false;
    for (const [scopeId, status] of Object.entries(s.statuses)) {
      const prev = prevState.get(scopeId);
      if (prev === status.state) continue;
      prevState.set(scopeId, status.state);
      const parsed = parseTerminalScopeId(scopeId);
      if (!parsed) continue;
      changed = true;
      const { projectId } = parsed;
      // Only the project's own presence (keyed by its project id) means "the project": the one whose edges load
      // and tear down the project's own state.
      const own = isHomeScopeId(scopeId);
      const sc = useNavigationStore.getState().scopes[projectId];
      // Whether the location the project's panels show is reached through THIS presence.
      const reachesShown = sc !== undefined && sc.key !== null && reachScopeOf(sc) === scopeId;
      if (status.state === 'connected') {
        if (own) {
          loadProject(projectId);
          if (sc?.homeKey) forced.add(sc.homeKey);
        }
        // A (re)connect reads what it reaches fresh, and tells main again which location the panels show.
        if (reachesShown) {
          forced.add(sc.key!);
          forgetHold(projectId);
        }
      } else if (status.state === 'disconnected' || status.state === 'failed') {
        if (own) clearProject(projectId);
        // Main released the panel location it held through this presence on the same edge (and only that one: a
        // location held through another presence stays held when this one goes down).
        if (reachesShown) forgetHold(projectId);
      }
    }
    if (changed) syncLocations(forced);
  });

  // The shown location changes with the active window (following), a pin, or the project list.
  const offNavigation = useNavigationStore.subscribe(() => syncLocations());
  // Where the project's windows are decides what stays resident and what is evicted.
  const offAgentWindows = useAgentWindowsStore.subscribe(() => syncLocations());
  const offTerminalWindows = useTerminalWindowsStore.subscribe(() => syncLocations());
  const offTerminalFolders = useTerminalFoldersStore.subscribe(() => syncLocations());
  const offWindows = (): void => {
    offAgentWindows();
    offTerminalWindows();
    offTerminalFolders();
  };

  // ---- watch events, routed by (location, category) ----
  // An event carries the location it was watched at (main sends one copy per project holding it): routed to that
  // location's slices, once. An event without a location (an older main) concerns the project's home.
  let lastEvent: { key: string; signature: string; projectId: string } | null = null;
  const offWatch = subscribeWatch({
    interest: ['working-tree', 'git-state', 'beads'],
    onEvent: (event) => {
      const { projectId, categories } = event;
      if (!projectId) return;
      const key =
        event.hostId !== undefined && event.root !== undefined
          ? keyOfLocation({ hostId: event.hostId, root: event.root })
          : homeKeyOf(projectId);
      // Only a location the panels hold data for (live, or resident).
      const resident =
        key !== null &&
        (live.has(key) ||
          key in (useWorktreeStore.getState().byLocation ?? {}) ||
          key in (useBeadsStore.getState().byLocation ?? {}));
      if (!key || !resident) return;
      const signature = `${event.at}|${event.worktreePath ?? ''}|${categories.join(',')}|${event.paths.join('\0')}`;
      // The same batch sent again for ANOTHER project holding the location is a copy; one project's own batches
      // are never dropped.
      if (lastEvent && lastEvent.key === key && lastEvent.signature === signature && lastEvent.projectId !== projectId) return;
      lastEvent = { key, signature, projectId };
      if (categories.includes('git-state')) {
        // Branch switch / commit alters the worktree branch + baseline. Re-list
        // worktrees, then refresh the changeset explicitly: the selected path
        // usually stays the same (no selection transition to observe), but its
        // underlying git state changed, so the changeset must reload.
        void useWorktreeStore
          .getState()
          .loadWorktrees(key)
          .then(() => useChangesStore.getState().refresh(key));
      } else if (categories.includes('working-tree')) {
        void useChangesStore.getState().refresh(key);
      }
      if (categories.includes('beads') && beadsEventIsForSelection(key, event.worktreePath)) {
        void useBeadsStore.getState().load(key);
      }
    },
  });

  // ---- project removal eviction (diff projects.list()) ----
  // A projectId that disappears from the list → evict its own state; its locations follow in `syncLocations`
  // (the navigation value drops its scope in the same change). A projectId going `disconnected` is handled by the
  // status path above (clear, not evict).
  let knownIds = new Set(useProjectsStore.getState().projects.map((p) => p.id));
  const offProjects = useProjectsStore.subscribe((s) => {
    const nextIds = new Set(s.projects.map((p) => p.id));
    for (const id of knownIds) {
      if (!nextIds.has(id)) {
        evictProject(id);
        // Its own presence and its presences on other hosts.
        for (const scopeId of [...prevState.keys()]) {
          if (parseTerminalScopeId(scopeId)?.projectId === id) prevState.delete(scopeId);
        }
        forgetHold(id);
      }
    }
    knownIds = nextIds;
  });

  return () => {
    offAttention();
    offAgentPanes();
    offWorktree();
    offStatus();
    offNavigation();
    offWindows();
    offWatch();
    offProjects();
  };
}

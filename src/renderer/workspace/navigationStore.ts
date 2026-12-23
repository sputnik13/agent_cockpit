/**
 * The navigation value (docs/ARCHITECTURE.md "Panels by Location"): the active project,
 * each project's active window, and the LOCATION each project's panels show, in ONE store that changes in one `set`.
 *
 * Changes, Explorer, Workgraph, the location chip and the new opens of Content read the active project and its
 * shown location from here, and nothing else: they select `byLocation[key]` synchronously from this value, so no
 * render can pair one project (or window) with another location's data. The value is DERIVED, recomputed
 * synchronously from its inputs on every change of any of them:
 *
 * - `useProjectsStore`: the projects (each with its home location and panel setting, from main) and `activeId`;
 * - `useWorkspaceTabsStore`: each project's active strip tab (`agent:<id>` is an agent window);
 * - `useAgentWindowsStore`: each recorded agent window's location (main's `windowLocationOf`).
 *
 * The shown location is `shownLocationOf(setting, home, activeWindow)`: pinned (to the home, or a location) whatever
 * window is active; following, the active agent window's location on the home's host, else the home. A terminal tab
 * is always at the home (legacy tmux and mux terminal windows have no records yet).
 *
 * `projectsStore.activeId` stays the source of the active project (it is set after the connect, as before); this store
 * mirrors it in the same tick, so every reader of THIS store sees the project and its location change together.
 */
import { create } from 'zustand';
import { LOCAL_HOST_ID, LOCATION_KEY_SEPARATOR, locationKey, type Location } from '@shared/hostProject/keys';
import { DEFAULT_PANEL_LOCATION, shownLocationOf, type PanelLocation } from '@shared/hostProject/panelLocation';
import type { ProjectInfo } from '@shared/ipc/channels';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { useSessionStore } from '@renderer/providerClient/sessionStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { loadTabsSlice, useWorkspaceTabsStore } from './workspaceTabsStore';

/** What one project's panels show. */
export interface PanelScope {
  projectId: string;
  /** The location shown (null: the project has no home and no pin, e.g. a project main could not key). */
  location: Location | null;
  /** `locationKey` of `location` (the data stores' key); null with no location. */
  key: string | null;
  /** The project's home and its key. */
  home: Location | null;
  homeKey: string | null;
  /** The stored setting (pinned to the home when main sent none). */
  setting: PanelLocation;
  /** Whether the panels follow the active window (the chip's mode word). */
  following: boolean;
  /** The location of the active window (null: a terminal tab, no active tab, or an agent window main has no location for). */
  activeWindow: Location | null;
}

interface NavigationState {
  activeProjectId: string | null;
  /** Per project. */
  scopes: Record<string, PanelScope>;
}

/** The key of a location, or (a root that is not canonical-able) the host and the root as given. */
export function keyOfLocation(location: Location): string {
  try {
    return locationKey(location.hostId, location.root);
  } catch {
    return `${location.hostId}${LOCATION_KEY_SEPARATOR}${location.root}`;
  }
}

/**
 * A project's home: main's (`ProjectInfo.home`), else, for a local project (a test double or an older main), this
 * computer and its root. A remote project main has not keyed gets a placeholder host id that names only it: its
 * panels read through the project (never by location), so no read is addressed by the placeholder.
 */
export function homeOfProject(project: ProjectInfo): Location | null {
  if (project.home !== undefined) return project.home;
  const c = project.connection as ProjectInfo['connection'] | undefined;
  if (!c) return null;
  if (c.kind === 'local') return { hostId: LOCAL_HOST_ID, root: c.rootPath };
  return { hostId: `project:${project.id}`, root: c.remotePath };
}

/**
 * The stored active tab of each project whose tabs are not loaded, read from storage once per project list (not on
 * every recompute: a tab switch or an agent-window change recomputes every scope). The store writes a project's
 * stored slice only after loading it (`save` always puts the project in `byProject`, which then answers), and an
 * eviction comes with a new project list, so a cached entry is true for as long as the list it was read under.
 */
const storedActive = { projects: null as unknown, byProject: new Map<string, string | null>() };

function activeTabOf(projectId: string): string | null {
  const loaded = useWorkspaceTabsStore.getState().byProject[projectId];
  if (loaded) return loaded.active;
  const projects = useProjectsStore.getState().projects;
  if (storedActive.projects !== projects) {
    storedActive.projects = projects;
    storedActive.byProject.clear();
  }
  if (!storedActive.byProject.has(projectId)) storedActive.byProject.set(projectId, loadTabsSlice(projectId).active);
  return storedActive.byProject.get(projectId) ?? null;
}

function activeWindowOf(projectId: string): Location | null {
  const active = activeTabOf(projectId);
  if (!active || !active.startsWith('agent:')) return null;
  return useAgentWindowsStore.getState().locations[projectId]?.[active.slice('agent:'.length)] ?? null;
}

function scopeOf(project: ProjectInfo): PanelScope {
  const home = homeOfProject(project);
  const setting = project.panel ?? DEFAULT_PANEL_LOCATION;
  const activeWindow = activeWindowOf(project.id);
  const location = shownLocationOf(setting, home, activeWindow);
  return {
    projectId: project.id,
    location,
    key: location ? keyOfLocation(location) : null,
    home,
    homeKey: home ? keyOfLocation(home) : null,
    setting,
    following: setting.mode === 'follow',
    activeWindow,
  };
}

const sameLoc = (a: Location | null, b: Location | null): boolean =>
  a === b || (a !== null && b !== null && a.hostId === b.hostId && a.root === b.root);

function sameScope(a: PanelScope | undefined, b: PanelScope): boolean {
  return (
    a !== undefined &&
    a.key === b.key &&
    a.homeKey === b.homeKey &&
    sameLoc(a.location, b.location) &&
    sameLoc(a.home, b.home) &&
    sameLoc(a.activeWindow, b.activeWindow) &&
    a.following === b.following &&
    JSON.stringify(a.setting) === JSON.stringify(b.setting)
  );
}

export const useNavigationStore = create<NavigationState>(() => ({ activeProjectId: null, scopes: {} }));

/** Recompute the value from its inputs; one `set`, and none when nothing changed (so no reader re-renders). */
export function recomputeNavigation(): void {
  const { projects, activeId } = useProjectsStore.getState();
  const prev = useNavigationStore.getState();
  const scopes: Record<string, PanelScope> = {};
  let changed = prev.activeProjectId !== activeId;
  for (const project of projects ?? []) {
    const next = scopeOf(project);
    const old = prev.scopes[project.id];
    scopes[project.id] = old && sameScope(old, next) ? old : next;
    if (scopes[project.id] !== old) changed = true;
  }
  if (Object.keys(prev.scopes).length !== Object.keys(scopes).length) changed = true;
  if (changed) useNavigationStore.setState({ activeProjectId: activeId, scopes });
}

// Always on: the value is a pure derivation, recomputed in the same tick as any input changes.
useProjectsStore.subscribe(recomputeNavigation);
useWorkspaceTabsStore.subscribe(recomputeNavigation);
useAgentWindowsStore.subscribe(recomputeNavigation);
recomputeNavigation();

const NO_SCOPES: Record<string, PanelScope> = {};

/** The active project's panel scope (null: no active project). Panels read the project AND the location from it. */
export function selectActiveScope(s: NavigationState): PanelScope | null {
  return s.activeProjectId ? (s.scopes[s.activeProjectId] ?? null) : null;
}

/**
 * Hook: the active project as the navigation value has it (set in the SAME `set` as every scope). Panels pair it with
 * `useActiveKey()`/`useActiveScope()`, never with `projectsStore.activeId`, which changes in another store's set.
 */
export function useActiveProjectId(): string | null {
  return useNavigationStore((s) => s.activeProjectId);
}

/** The active project as the navigation value has it, imperatively. */
export function activeProjectIdOf(): string | null {
  return useNavigationStore.getState().activeProjectId;
}

/** Hook: the active project's panel scope. */
export function useActiveScope(): PanelScope | null {
  return useNavigationStore(selectActiveScope);
}

/** A project's panel scope, imperatively (null when the project is not listed). */
export function scopeOfProject(projectId: string): PanelScope | null {
  return (useNavigationStore.getState().scopes ?? NO_SCOPES)[projectId] ?? null;
}

/** The key of the location a project's panels show (null when none). */
export function shownKeyOf(projectId: string): string | null {
  return scopeOfProject(projectId)?.key ?? null;
}

/** The key of a project's home location (null when none). */
export function homeKeyOf(projectId: string): string | null {
  return scopeOfProject(projectId)?.homeKey ?? null;
}

/** The location a key names (a listed project's shown location or home), or null. */
export function locationOfKey(key: string): Location | null {
  for (const s of Object.values(useNavigationStore.getState().scopes)) {
    if (s.key === key && s.location) return s.location;
    if (s.homeKey === key && s.home) return s.home;
  }
  return null;
}

/** Hook: the key of the location a project's panels show (null when none). */
export function useShownKey(projectId: string | null): string | null {
  return useNavigationStore((s) => (projectId ? (s.scopes[projectId]?.key ?? null) : null));
}

/** Hook: the key of the location the ACTIVE project's panels show (null when none). */
export function useActiveKey(): string | null {
  return useNavigationStore((s) => (s.activeProjectId ? (s.scopes[s.activeProjectId]?.key ?? null) : null));
}

/** Whether `key` is some listed project's home. */
export function isHomeKey(key: string): boolean {
  return Object.values(useNavigationStore.getState().scopes).some((s) => s.homeKey === key);
}

/**
 * The project whose UI memory (a remembered selection, the workgraph view) a location's panels use: the active
 * project when it shows `key`, else the first listed project that shows it, else null.
 */
export function memoryProjectOf(key: string): string | null {
  const { activeProjectId, scopes } = useNavigationStore.getState();
  if (activeProjectId && scopes[activeProjectId]?.key === key) return activeProjectId;
  return Object.values(scopes).find((s) => s.key === key)?.projectId ?? null;
}

/**
 * How a location's data is read (explicit addressing either way): a project's HOME is read through a CONNECTED project
 * at it, as before step 4, so a project with one host and one directory reads exactly as it did; any other location
 * is read by `{hostId, root}`, which main serves only for a location one of its records names.
 *
 * A home that no connected project is at (its projects never opened or disconnected) but that a CONNECTED project's
 * panels show (following a window there, or pinned) is read by location too: main has no session for the home's
 * projects (`providerFor` refuses `SessionGoneError`), and the showing project's window record or pin names the
 * location. With no connected project at or showing it, the home is addressed through one of its projects (the
 * active one, else the first), which fails until one connects; nothing loads it then (`panelDataSync`).
 */
export type ReadTarget = { kind: 'project'; projectId: string } | { kind: 'location'; location: Location };

export function readTargetOf(key: string): ReadTarget | null {
  const { activeProjectId, scopes } = useNavigationStore.getState();
  const statuses = useSessionStore.getState().statuses;
  const connected = (projectId: string): boolean => statuses[projectId]?.state === 'connected';
  const homes = Object.values(scopes).filter((s) => s.homeKey === key);
  const atHome = homes.find((s) => connected(s.projectId));
  if (atHome) return { kind: 'project', projectId: atHome.projectId };
  const shown = Object.values(scopes).filter((s) => s.key === key && s.location !== null);
  const shownConnected = shown.find((s) => connected(s.projectId));
  if (homes.length > 0 && !shownConnected) {
    const pick = homes.find((s) => s.projectId === activeProjectId) ?? homes[0]!;
    return { kind: 'project', projectId: pick.projectId };
  }
  const by = shownConnected ?? shown[0];
  return by?.location ? { kind: 'location', location: by.location } : null;
}

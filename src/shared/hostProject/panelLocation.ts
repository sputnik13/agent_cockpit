/**
 * Panel locations (docs/ARCHITECTURE.md "Panels by Location"): which location
 * (a directory root on one host) a project's Changes, Explorer, Workgraph and the new opens of Content show.
 *
 * One value per project, never per panel: `follow` (the active window's location, on any host; the home when there
 * is none), `pinned-home` (symbolic: whatever the project's home is now, so an older build editing the connection
 * carries the panels with it), or `pinned` to an explicit location on any host. Persisted by main in
 * `agent_cockpit_project_meta`.
 *
 * Pure: shared by main (what a project owns, what it is held at) and the renderer (what it shows).
 */
import { canonicalRoot, type Location } from './keys';

/** A project's panel-location setting. */
export type PanelLocation =
  | { mode: 'follow' }
  | { mode: 'pinned-home' }
  | { mode: 'pinned'; hostId: string; root: string };

/** The setting of a project with none stored: pinned to its home (a migrated project shows what it showed). */
export const DEFAULT_PANEL_LOCATION: PanelLocation = Object.freeze({ mode: 'pinned-home' }) as PanelLocation;

/** Whether `dir` is `root` or nested under it (both absolute; compared in canonical form). */
export function isInsideRoot(dir: string, root: string): boolean {
  try {
    const d = canonicalRoot(dir);
    const r = canonicalRoot(root);
    return d === r || d.startsWith(r === '/' ? '/' : `${r}/`);
  } catch {
    return false;
  }
}

/**
 * The location a window record resolves to (proposal Q2 `location_root`): its resolved root; else, unresolved, the
 * project's home when its directory is inside the home on the same host; else its directory. The one definition:
 * main serves (and holds) exactly the locations this names, and the renderer follows to the same ones.
 */
export function windowLocationOf(
  window: { hostId: string; directory: string; locationRoot?: string | null },
  home: Location | null,
): Location {
  const root =
    window.locationRoot ??
    (home && home.hostId === window.hostId && isInsideRoot(window.directory, home.root) ? home.root : window.directory);
  return { hostId: window.hostId, root };
}

/** Whether two locations are the same (root compared canonical). */
export function sameLocation(a: Location | null | undefined, b: Location | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.hostId !== b.hostId) return false;
  try {
    return canonicalRoot(a.root) === canonicalRoot(b.root);
  } catch {
    return a.root === b.root;
  }
}

/**
 * The location a project's panels show: pinned (explicitly, or to the project folder) whatever window is active;
 * following, the active window's location on whichever host it runs, else the project folder (no active window, or
 * one main has no location for). A pin is shown where it points, on any host: main accepts one only at a location
 * the project owns (its folder, a window's location, an earlier pin). Which host the project folder is on is never a
 * condition here. Whether the location can be READ is another matter (the project's presence on that host must be
 * connected): a location whose host is down is still the shown one, and the panels say so, never another's data.
 */
export function shownLocationOf(
  setting: PanelLocation,
  home: Location | null,
  activeWindow: Location | null,
): Location | null {
  if (setting.mode === 'pinned') return { hostId: setting.hostId, root: setting.root };
  if (setting.mode === 'pinned-home') return home;
  return activeWindow ?? home;
}

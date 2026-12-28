/**
 * The hosts a project has windows on besides its folder's host, and their attach: the ONE derivation, called by
 * exactly three routes (a user switch `nav:set`, `projects:activate`, the startup restore in `activeRestore.ts`;
 * a reconnect of the shown project attaches nothing). A project's presence on such a host is attached only for
 * the project being shown, in the background: nothing here waits for a host, and a host that does not connect is
 * that presence's own status (`evt:scope-status`, with Reconnect), reported at WARN and never a failed switch or a
 * delayed start.
 *
 * The sources are passed in (main's records): this module reads no store and never which project is active.
 */
import type { Location } from '@shared/hostProject/keys';

/** Main's records of a project, as the attach reads them. */
export interface RecordedHostSources {
  /** The project folder's location; null when its record resolves to none. */
  home(projectId: string): Location | null;
  /** The project's terminal window records (a closed-marked one is no tab). */
  terminalRecords(projectId: string): ReadonlyArray<{ hostId: string; directory: string; closedAt: string | null }>;
  /** The project's panel pin when it is on another host than the project folder's; else null. */
  pin(projectId: string, home: Location | null): Location | null;
  /** The project's agent windows as main records them. */
  agentWindows(projectId: string): ReadonlyArray<{ hostId: string; directory: string }>;
}

export interface AttachRecordedHostsDeps extends RecordedHostSources {
  attach(projectId: string, hostId: string, directory: string): Promise<unknown>;
  /** A host that did not connect (the presence stays disconnected or failed; Reconnect is the way back). */
  warn(projectId: string, hostId: string, err: unknown): void;
}

/**
 * Each host other than the project folder's that a live record of the project names, with the directory its
 * presence is seeded with (the first record's, in this order: terminal windows, the pin, agent windows).
 */
export function recordedHostsOf(sources: RecordedHostSources, projectId: string): Map<string, string> {
  const home = sources.home(projectId);
  const byHost = new Map<string, string>();
  for (const r of sources.terminalRecords(projectId)) {
    // A record the user closed (`closed_at`) is no tab: it never makes a host connect.
    if (r.closedAt !== null) continue;
    if (r.hostId !== home?.hostId && !byHost.has(r.hostId)) byHost.set(r.hostId, r.directory);
  }
  // A pin on another host is read (and held) through the project's presence there, tab or no tab.
  const pin = sources.pin(projectId, home);
  if (pin && !byHost.has(pin.hostId)) byHost.set(pin.hostId, pin.root);
  // The project's agent tabs on other hosts need their host too (their sessions are restored on its connect).
  for (const r of sources.agentWindows(projectId)) {
    if (home && r.hostId !== home.hostId && !byHost.has(r.hostId)) byHost.set(r.hostId, r.directory);
  }
  return byHost;
}

/**
 * Start the attach of every host {@link recordedHostsOf} names, without waiting for any. Returns at once; a
 * rejected attach is handed to `warn`. Throws only when a record cannot be read (nothing was started then).
 */
export function attachRecordedHosts(deps: AttachRecordedHostsDeps, projectId: string): void {
  for (const [hostId, directory] of recordedHostsOf(deps, projectId)) {
    void deps.attach(projectId, hostId, directory).catch((err: unknown) => deps.warn(projectId, hostId, err));
  }
}

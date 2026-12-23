/**
 * Which agent tabs a project has, as main records them (step 4, P4.4: an agent tab is a window record in
 * `store.db`, read over `windows:list`, announced by `evt:windows-changed`). The renderer never writes it.
 *
 * Membership only: what a tab shows comes from the harness listing (`harnessStore`), and the strip order stays in
 * `workspaceTabsStore`. Two readers: the strip keeps the saved slot and name of a recorded tab whatever a listing
 * says (`useUnifiedStrip`), and a record the harness slice does not have yet makes the slice list again
 * (`restoreHarnessTabs`), so a tab main adds on its own (a pass that adopts a session) appears without a reconnect.
 *
 * Records outlive a disconnect (they are main's memory, not the connection's), so nothing here is cleared on one;
 * the slice goes only when the project is removed. A read that fails leaves the slice as it was (or absent): then
 * nothing is kept beyond what the listing says, as before step 4.
 */
import { create } from 'zustand';
import type { Location } from '@shared/hostProject/keys';
import { sameLocation } from '@shared/hostProject/panelLocation';
import { agentCockpit } from '../providerClient';

/** Per agent id, the location its window resolves to (step 4, P4.3; the panels follow to it). */
export type AgentWindowLocations = Readonly<Record<string, Location>>;

interface AgentWindowsState {
  /** Per project, the agent ids with a window record (closed records are not listed). Absent until first read. */
  byProject: Record<string, ReadonlySet<string>>;
  /** Per project, each recorded agent window's location, as main resolves it (absent from an older main). */
  locations: Record<string, AgentWindowLocations>;
  set: (projectId: string, ids: ReadonlySet<string>, locations?: AgentWindowLocations) => void;
  evict: (projectId: string) => void;
}

const sameLocations = (a: AgentWindowLocations | undefined, b: AgentWindowLocations): boolean =>
  a !== undefined &&
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(b).every(([id, loc]) => sameLocation(a[id], loc));

const sameIds = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean =>
  a !== undefined && a.size === b.size && [...b].every((id) => a.has(id));

export const useAgentWindowsStore = create<AgentWindowsState>((set) => ({
  byProject: {},
  locations: {},
  set: (projectId, ids, locations) =>
    set((s) => {
      const idsSame = sameIds(s.byProject[projectId], ids);
      const locsSame = locations === undefined || sameLocations(s.locations[projectId], locations);
      if (idsSame && locsSame) return s;
      return {
        byProject: idsSame ? s.byProject : { ...s.byProject, [projectId]: ids },
        locations: locsSame ? s.locations : { ...s.locations, [projectId]: locations },
      };
    }),
  evict: (projectId) =>
    set((s) => {
      if (!(projectId in s.byProject) && !(projectId in s.locations)) return s;
      const next = { ...s.byProject };
      delete next[projectId];
      const locations = { ...s.locations };
      delete locations[projectId];
      return { byProject: next, locations };
    }),
}));

const EMPTY: ReadonlySet<string> = new Set();

/** The project's recorded agent ids (empty until read). */
export const selectAgentWindows =
  (projectId: string) =>
  (s: AgentWindowsState): ReadonlySet<string> =>
    s.byProject[projectId] ?? EMPTY;

type Changed = (projectId: string, ids: ReadonlySet<string>) => void;
let subscription: (() => void) | null = null;
let changed: Changed | null = null;

/** Read the project's records now. Resolves to the ids read, or null when they could not be read. */
export async function refreshAgentWindows(projectId: string): Promise<ReadonlySet<string> | null> {
  let ids: ReadonlySet<string>;
  const locations: Record<string, Location> = {};
  try {
    const windows = await agentCockpit.windows.list(projectId);
    ids = new Set(windows.map((w) => w.id));
    for (const w of windows) if (w.location) locations[w.id] = w.location;
  } catch {
    return null;
  }
  useAgentWindowsStore.getState().set(projectId, ids, locations);
  return ids;
}

/**
 * Follow main's record changes (idempotent). `onChanged` is told the ids read after each change main announced (never
 * after a read the caller asked for itself, so a reader that lists again on it cannot loop). An app without the
 * windows bridge (a test double) is left unsubscribed.
 */
export function watchAgentWindows(onChanged: Changed): void {
  changed = onChanged;
  if (subscription) return;
  try {
    subscription = agentCockpit.windows.onChanged(({ projectId }) => {
      void refreshAgentWindows(projectId).then((ids) => {
        if (ids) changed?.(projectId, ids);
      });
    });
  } catch {
    subscription = null;
  }
}


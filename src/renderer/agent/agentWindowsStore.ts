/**
 * Which agent tabs a project has, as main records them (an agent tab is a window record in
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
import type { AgentWindowInfo } from '@shared/windows';
import { sameLocation } from '@shared/hostProject/panelLocation';
import { agentCockpit } from '../providerClient';
import { withoutKey } from '../lib/recordOps';

/** Per agent id, the location its window resolves to (step 4; the panels follow to it). */
export type AgentWindowLocations = Readonly<Record<string, Location>>;

/** What main's record says of one agent tab: the host its session runs on, its folder, harness and name. */
export type AgentWindowFacts = Pick<AgentWindowInfo, 'hostId' | 'directory' | 'harness' | 'title' | 'launchProfile'>;
/** Per agent id, its record's facts. */
export type AgentWindowFactsById = Readonly<Record<string, AgentWindowFacts>>;

interface AgentWindowsState {
  /** Per project, the agent ids with a window record (closed records are not listed). Absent until first read. */
  byProject: Record<string, ReadonlySet<string>>;
  /** Per project, each recorded agent window's location, as main resolves it (absent from an older main). */
  locations: Record<string, AgentWindowLocations>;
  /**
   * Per project, each recorded agent window's own facts. The HOST is the one main resolves every call of that agent
   * by (docs/ARCHITECTURE.md "Agents on Any Host"); the renderer reads it only to show the tab on its host and to
   * know which presence's status applies to it.
   */
  facts: Record<string, AgentWindowFactsById>;
  set: (projectId: string, ids: ReadonlySet<string>, locations?: AgentWindowLocations, facts?: AgentWindowFactsById) => void;
  evict: (projectId: string) => void;
}

const sameLocations = (a: AgentWindowLocations | undefined, b: AgentWindowLocations): boolean =>
  a !== undefined &&
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(b).every(([id, loc]) => sameLocation(a[id], loc));

const sameFacts = (a: AgentWindowFactsById | undefined, b: AgentWindowFactsById): boolean =>
  a !== undefined &&
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(b).every(([id, f]) => {
    const h = a[id];
    return h !== undefined && h.hostId === f.hostId && h.directory === f.directory && h.harness === f.harness && h.title === f.title && h.launchProfile === f.launchProfile;
  });

const sameIds = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean =>
  a !== undefined && a.size === b.size && [...b].every((id) => a.has(id));

export const useAgentWindowsStore = create<AgentWindowsState>((set) => ({
  byProject: {},
  locations: {},
  facts: {},
  set: (projectId, ids, locations, facts) =>
    set((s) => {
      const idsSame = sameIds(s.byProject[projectId], ids);
      const locsSame = locations === undefined || sameLocations(s.locations[projectId], locations);
      const factsSame = facts === undefined || sameFacts(s.facts[projectId], facts);
      if (idsSame && locsSame && factsSame) return s;
      return {
        byProject: idsSame ? s.byProject : { ...s.byProject, [projectId]: ids },
        locations: locsSame ? s.locations : { ...s.locations, [projectId]: locations },
        facts: factsSame ? s.facts : { ...s.facts, [projectId]: facts },
      };
    }),
  evict: (projectId) =>
    set((s) => {
      if (!(projectId in s.byProject) && !(projectId in s.locations) && !(projectId in s.facts)) return s;
      const next = withoutKey(s.byProject, projectId);
      const locations = withoutKey(s.locations, projectId);
      return { byProject: next, locations, facts: withoutKey(s.facts, projectId) };
    }),
}));

const EMPTY: ReadonlySet<string> = new Set();
const NO_FACTS: AgentWindowFactsById = Object.freeze({});

/** The project's recorded agent windows' facts, by agent id (empty until read). */
export const selectAgentWindowFacts =
  (projectId: string) =>
  (s: Pick<AgentWindowsState, 'facts'>): AgentWindowFactsById =>
    s.facts[projectId] ?? NO_FACTS;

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
  const facts: Record<string, AgentWindowFacts> = {};
  try {
    const windows = await agentCockpit.windows.list(projectId);
    ids = new Set(windows.map((w) => w.id));
    for (const w of windows) {
      if (w.location) locations[w.id] = w.location;
      if (typeof w.hostId === 'string') facts[w.id] = { hostId: w.hostId, directory: w.directory, harness: w.harness, title: w.title, ...(w.launchProfile ? { launchProfile: w.launchProfile } : {}) };
    }
  } catch {
    return null;
  }
  useAgentWindowsStore.getState().set(projectId, ids, locations, facts);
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


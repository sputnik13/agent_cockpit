/**
 * Where each project's shown tab runs (docs/ARCHITECTURE.md "One Status per Presence"): its name, its host and its
 * folder, published by the project's own workspace in ONE value. The status bar reads the entry of the project it
 * shows, so it names the active tab's host and folder (never the project's first host) and can never pair one
 * project with another project's tab or host.
 *
 * Memory only. An entry is the workspace's last word for that project; it leaves with the project.
 */
import { create } from 'zustand';
import { withoutKey } from '../lib/recordOps';

export interface ActiveTabPlace {
  /** The shown tab's name ("shell", a harness label, a session title); null with no tab. */
  label: string | null;
  /** The host the tab runs on (the project folder's host with no tab). */
  hostId: string;
  /** The tab's folder on that host; null when not known. */
  directory: string | null;
}

interface ActiveTabPlaceState {
  byProject: Record<string, ActiveTabPlace>;
  set: (projectId: string, place: ActiveTabPlace) => void;
  evict: (projectId: string) => void;
}

const same = (a: ActiveTabPlace | undefined, b: ActiveTabPlace): boolean =>
  a !== undefined && a.label === b.label && a.hostId === b.hostId && a.directory === b.directory;

export const useActiveTabPlaceStore = create<ActiveTabPlaceState>((set) => ({
  byProject: {},
  set: (projectId, place) =>
    set((s) => (same(s.byProject[projectId], place) ? s : { byProject: { ...s.byProject, [projectId]: place } })),
  evict: (projectId) => set((s) => (projectId in s.byProject ? { byProject: withoutKey(s.byProject, projectId) } : s)),
}));

/**
 * Which panel location main holds READ-ONLY, per project (docs/ARCHITECTURE.md "Panels by Location", "A location
 * too broad to watch"). Main answers every `watch:hold-panel-location` with whether the location it now holds for
 * the project's panels got a watch; one that is too broad (`/`, a home directory, a directory that contains a
 * project folder) gets none, so Changes, Explorer and Workgraph there are read when shown and on Refresh, and do
 * not update by themselves. The location chip says so. Written only by `panelDataSync` (the one sender of the
 * hold); this is display state, never a second answer to "is it watched".
 */
import { create } from 'zustand';

interface PanelWatchState {
  /** Project id to the key of the location main holds for its panels with no watch. Absent: watched, or none held. */
  unwatched: Record<string, string>;
}

export const usePanelWatchStore = create<PanelWatchState>(() => ({ unwatched: {} }));

/** Record that `projectId`'s panel location `key` is held read-only (null: it is watched, or nothing is held). */
export function setPanelUnwatched(projectId: string, key: string | null): void {
  usePanelWatchStore.setState((s) => {
    if ((s.unwatched[projectId] ?? null) === key) return s;
    const unwatched = { ...s.unwatched };
    if (key === null) delete unwatched[projectId];
    else unwatched[projectId] = key;
    return { unwatched };
  });
}

/** Whether `projectId`'s panels show `key` with no watch behind it. */
export function selectPanelUnwatched(projectId: string, key: string | null) {
  return (s: PanelWatchState): boolean => key !== null && s.unwatched[projectId] === key;
}

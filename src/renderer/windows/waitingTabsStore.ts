/**
 * Terminal tabs that wait for their host (docs/design/unified-tabs.md "A tab that waits for its host"). A terminal
 * asked for on a host whose presence is not connected is accepted at once: its tab is listed here, shows the offline
 * card for that host, and the terminal is created by main once the presence is connected (the workspace asks then).
 * A create main refuses (the folder is missing there) ends the tab with the reason; the user closes it.
 *
 * MEMORY ONLY: nothing here is persisted, so a waiting tab is lost at quit and on a renderer reload, and no older
 * build ever sees one. Its strip id is `term:host:<hostId>:wait-<n>`: the `host` namespace of main's window
 * records, with an id no record can have (a record id is a UUID), so the strip's source for recorded windows owns
 * it and drops a stale saved id once the records are read.
 */
import { create } from 'zustand';
import { tabKeyId, type TabKey } from '../workspace/workspaceTabsStore';
import { withoutKey } from '../lib/recordOps';

const WAIT_PREFIX = 'wait-';

export type WaitingPhase =
  /** Its host is not connected yet. */
  | 'waiting'
  /** Its host connected: main was asked for the terminal. */
  | 'opening'
  /** Main refused the terminal; `message` says why. */
  | 'ended';

export interface WaitingTab {
  /** The strip tab id. */
  id: string;
  key: TabKey & { kind: 'terminal' };
  hostId: string;
  /** The folder as asked for (its host checks it once connected). */
  directory: string;
  phase: WaitingPhase;
  message?: string;
}

interface WaitingTabsState {
  byProject: Record<string, readonly WaitingTab[]>;
  add: (projectId: string, hostId: string, directory: string) => WaitingTab;
  setPhase: (projectId: string, id: string, phase: WaitingPhase, message?: string) => void;
  remove: (projectId: string, id: string) => void;
  evict: (projectId: string) => void;
}

let next = 1;

const NONE: readonly WaitingTab[] = Object.freeze([]);

export const useWaitingTabsStore = create<WaitingTabsState>((set) => ({
  byProject: {},
  add: (projectId, hostId, directory) => {
    const key = { kind: 'terminal' as const, backend: 'host' as const, epoch: hostId, id: `${WAIT_PREFIX}${next++}` };
    const tab: WaitingTab = { id: tabKeyId(key), key, hostId, directory, phase: 'waiting' };
    set((s) => ({ byProject: { ...s.byProject, [projectId]: [...(s.byProject[projectId] ?? NONE), tab] } }));
    return tab;
  },
  setPhase: (projectId, id, phase, message) =>
    set((s) => {
      const list = s.byProject[projectId];
      if (!list?.some((t) => t.id === id)) return s;
      return {
        byProject: {
          ...s.byProject,
          [projectId]: list.map((t) => {
            if (t.id !== id) return t;
            const { message: _old, ...rest } = t;
            return { ...rest, phase, ...(message !== undefined ? { message } : {}) };
          }),
        },
      };
    }),
  remove: (projectId, id) =>
    set((s) => {
      const list = s.byProject[projectId];
      if (!list?.some((t) => t.id === id)) return s;
      const left = list.filter((t) => t.id !== id);
      return { byProject: left.length > 0 ? { ...s.byProject, [projectId]: left } : withoutKey(s.byProject, projectId) };
    }),
  evict: (projectId) => set((s) => (projectId in s.byProject ? { byProject: withoutKey(s.byProject, projectId) } : s)),
}));

export const selectWaitingTabs =
  (projectId: string) =>
  (s: Pick<WaitingTabsState, 'byProject'>): readonly WaitingTab[] =>
    s.byProject[projectId] ?? NONE;

/** Whether a strip tab key names a waiting tab (never a window record). */
export function isWaitingTabKey(key: TabKey): boolean {
  return key.kind === 'terminal' && key.backend === 'host' && key.id.startsWith(WAIT_PREFIX);
}

/** The waiting tab a strip id names, among a project's. */
export function waitingTabOf(list: readonly WaitingTab[], id: string | null | undefined): WaitingTab | null {
  if (!id) return null;
  return list.find((t) => t.id === id) ?? null;
}

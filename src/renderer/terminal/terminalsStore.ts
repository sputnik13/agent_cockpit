import { create } from 'zustand';
import { agentCockpit, useProjectsStore } from '../providerClient';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import {
  clearTerminalDirectory,
  clearTerminalHarness,
  setTerminalDirectory,
  setTerminalHarness,
} from './terminalRegistry';
import { useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { loadTabsSlice, tabKeyId, useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { isOffHomeScope, projectOfScope } from '../windows/scopes';

/**
 * Per-project terminal tabs for the session-per-tab and cockpit-mux renderers.
 * Each key maps to a tmux session (agentCockpit-<projectId>-<key>) or a mux
 * pane; a project's list is restored from the provider on activation so
 * terminals survive IDE restarts. Switching tabs is purely client-side.
 *
 * Every project owns its own slice (`byProject[projectId]`), so a panel, or a
 * tab-strip adapter, reads one project's tabs without a mounted panel and can
 * never show another project's keys (docs/design/unified-tabs.md
 * "Tab model and strip composition").
 */
export interface TerminalsSlice {
  keys: string[];
  activeKey: string | null;
  /** True once a provider inventory for this project has been committed and
   *  the project has not disconnected since. Not authoritative while false. */
  loaded: boolean;
}

interface TerminalsState {
  /** Project whose inventory was last committed by `init` or extended by `add`.
   *  Guards the "empty inventory during a pending create" rule to the same
   *  activation it was written for (see `init`). */
  projectId: string | null;
  byProject: Record<string, TerminalsSlice>;
  /**
   * List the active project's terminals, or (`scopeId`, step 4 P4.5) those of one of its attachments to a host other
   * than its home: the list is committed under that scope id, and only while its project is still the active one.
   */
  init: (ensureInitialTerminal?: boolean, scopeId?: string) => Promise<void>;
  /**
   * Add a terminal tab to the active project, optionally with a caller-reserved stable key
   * and the directory its first open starts in. `scopeId` adds it to one of the project's attachments instead.
   */
  add: (key?: string, directory?: string, harness?: HarnessTerminalSpec, scopeId?: string) => string;
  addExisting: (key: string, projectId?: string) => void;
  remove: (key: string, projectId?: string) => void;
  close: (key: string) => Promise<void>;
  setActive: (key: string, projectId?: string) => void;
  /** The project disconnected: its list is no longer authoritative. Keys stay so
   *  mounted views can reattach; the next `init` replaces them. */
  clearForDisconnect: (projectId: string) => void;
  /** The project was removed. */
  evict: (projectId: string) => void;
  /** Backend switch: every project's tabs are gone. */
  resetAll: () => void;
}

const EMPTY_SLICE: TerminalsSlice = Object.freeze({
  keys: [],
  activeKey: null,
  loaded: false,
}) as TerminalsSlice;

/** A project's slice, or a stable empty slice (selectors never churn). */
export function terminalsSliceOf(
  s: Pick<TerminalsState, 'byProject'>,
  projectId: string | null | undefined,
): TerminalsSlice {
  return (projectId && s.byProject[projectId]) || EMPTY_SLICE;
}

/** The active project's tabs, for components. */
export function useActiveTerminals(): TerminalsSlice {
  const activeId = useProjectsStore((s) => s.activeId);
  return useTerminalsStore((s) => terminalsSliceOf(s, activeId));
}

function nextKey(keys: string[]): string {
  const set = new Set(keys);
  let n = 1;
  while (set.has(`t${n}`)) n += 1;
  return `t${n}`;
}

const SESSION_EPOCH = ''; // session-per-tab keys carry no backend epoch
const activeProject = (): string | null => useProjectsStore.getState().activeId;

export const useTerminalsStore = create<TerminalsState>((set, get) => {
  const patch = (projectId: string, fn: (cur: TerminalsSlice) => Partial<TerminalsSlice>): void =>
    set((s) => {
      const cur = terminalsSliceOf(s, projectId);
      return { byProject: { ...s.byProject, [projectId]: { ...cur, ...fn(cur) } } };
    });

  return {
    projectId: null,
    byProject: {},

    init: async (ensureInitialTerminal = true, scopeId) => {
      // Capture the selected project before awaiting provider I/O. A late list
      // from a previously selected project must never replace its tabs with
      // another activation's result.
      const projectId = scopeId ?? activeProject();
      if (!projectId) return;
      if (scopeId && projectOfScope(scopeId) !== activeProject()) return;
      // An explicit create may happen while this inventory request is in flight.
      // Do not let the older list response erase the new key and strand its mux
      // renderer before it can create the daemon-owned logical session.
      const initial = terminalsSliceOf(get(), projectId);
      let keys: string[] = [];
      let listed = true;
      try {
        keys = await agentCockpit.terminal.list(projectId);
      } catch {
        keys = [];
        listed = false;
      }
      if (activeProject() !== projectOfScope(projectId)) return;
      const cur = terminalsSliceOf(get(), projectId);
      if (cur.keys !== initial.keys || cur.activeKey !== initial.activeKey) return;
      // A newly requested mux pane is published to the tab store before its
      // XtermView has opened the daemon session. In that small interval an empty
      // inventory is not authoritative; applying it would unmount the only view
      // capable of completing the create. Only within the same activation: a
      // list cached from an earlier visit is replaced.
      // An attachment's body (P4.5) lists only while its project is the active one, so its list is always of this
      // activation; it never moves the top-level `projectId`, which tracks the HOME panel's activation only.
      if (keys.length === 0 && cur.keys.length > 0 && (isOffHomeScope(projectId) || get().projectId === projectId)) return;
      if (keys.length === 0 && ensureInitialTerminal) keys = ['t1'];
      // Keep the current tab when the inventory still has it. With no current tab (a cold
      // start: this activation has had no selection), restore the saved terminal tab so the
      // strip's own active tab survives a restart instead of resetting to the first key.
      const savedActive = (): string | null => {
        // An attachment has no saved terminal tab of its own (its windows are recorded by main; P4.5).
        if (isOffHomeScope(projectId)) return null;
        const held = useWorkspaceTabsStore.getState().byProject[projectId];
        const id = (held ?? loadTabsSlice(projectId)).active;
        const prefix = tabKeyId({ kind: 'terminal', backend: 'session', epoch: SESSION_EPOCH, id: '' });
        const key = id?.startsWith(prefix) ? id.slice(prefix.length) : null;
        return key && keys.includes(key) ? key : null;
      };
      set((s) => ({
        ...(isOffHomeScope(projectId) ? {} : { projectId }),
        byProject: {
          ...s.byProject,
          [projectId]: {
            keys,
            activeKey:
              cur.activeKey && keys.includes(cur.activeKey)
                ? cur.activeKey
                : (cur.activeKey ? null : savedActive()) ?? keys[0] ?? null,
            // A failed list is a synthesized fallback, never authoritative.
            loaded: listed,
          },
        },
      }));
    },

    add: (requestedKey, directory, harness, scopeId) => {
      const projectId = scopeId ?? activeProject();
      if (!projectId) return '';
      const cur = terminalsSliceOf(get(), projectId);
      const key =
        requestedKey && !cur.keys.includes(requestedKey) ? requestedKey : nextKey(cur.keys);
      // `nextKey` reuses keys: a directory left for an earlier tab under this key must never be inherited.
      if (directory) setTerminalDirectory(projectId, key, directory);
      else clearTerminalDirectory(projectId, key);
      // Likewise for a harness left by an earlier tab under a reused key.
      if (harness) setTerminalHarness(projectId, key, harness);
      else clearTerminalHarness(projectId, key);
      set((s) => ({
        ...(isOffHomeScope(projectId) ? {} : { projectId }),
        byProject: {
          ...s.byProject,
          [projectId]: { ...cur, keys: [...cur.keys, key], activeKey: key },
        },
      }));
      return key;
    },

    addExisting: (key, projectId = activeProject() ?? undefined) => {
      if (!projectId) return;
      patch(projectId, (cur) => ({
        keys: cur.keys.includes(key) ? cur.keys : [...cur.keys, key],
        activeKey: key,
      }));
    },

    remove: (key, projectId = activeProject() ?? undefined) => {
      if (!projectId || !get().byProject[projectId]) return;
      // `nextKey` reuses the lowest free key: a closed tab's name and saved
      // position must not be inherited by the next tab created under it.
      clearTerminalDirectory(projectId, key);
      // The saved order and the names are a project's (keyed by project id, persisted): an attachment's key is never
      // one of their ids, and a scope id is never written there.
      if (!isOffHomeScope(projectId)) {
        const id = tabKeyId({ kind: 'terminal', backend: 'session', epoch: '', id: key });
        useTerminalTabLabelsStore.getState().rename(projectId, id, '');
        const tabs = useWorkspaceTabsStore.getState();
        const order = tabs.byProject[projectId]?.order;
        if (order?.includes(id)) tabs.setOrder(projectId, order.filter((x) => x !== id));
      }
      patch(projectId, (cur) => {
        const keys = cur.keys.filter((item) => item !== key);
        return {
          keys,
          activeKey: cur.activeKey === key ? (keys[keys.length - 1] ?? null) : cur.activeKey,
        };
      });
    },

    close: async (key) => {
      const projectId = activeProject();
      // No project on screen: nothing to close (main never resolves a terminal call through its ambient project).
      if (!projectId) return;
      await agentCockpit.terminal.close(key, true, projectId); // kill the mux pane
      // The close is addressed to the project captured above; its completion
      // only edits that project's own slice.
      useTerminalsStore.getState().remove(key, projectId);
    },

    setActive: (key, projectId = activeProject() ?? undefined) => {
      if (!projectId) return;
      patch(projectId, () => ({ activeKey: key }));
    },

    clearForDisconnect: (projectId) => {
      const cur = get().byProject[projectId];
      if (!cur?.loaded) return;
      patch(projectId, () => ({ loaded: false }));
    },

    evict: (projectId) =>
      set((s) => {
        if (!(projectId in s.byProject) && s.projectId !== projectId) return s;
        const byProject = { ...s.byProject };
        delete byProject[projectId];
        return { byProject, projectId: s.projectId === projectId ? null : s.projectId };
      }),

    resetAll: () => set({ projectId: null, byProject: {} }),
  };
});

/**
 * `TerminalTabsSource`: the adapter that exposes the project's home terminal
 * tabs to the unified strip (docs/design/unified-tabs.md "Tab model and strip
 * composition"). It reads a per-project STORE, never a mounted panel: the
 * cockpit-mux daemon topology in `muxTopologyStore`.
 *
 * Labels are app-side names: the user's rename from `terminalTabLabelsStore`,
 * else the project directory's basename.
 *
 * `authoritative` means the list is loaded AND the project is connected; only
 * then may the strip prune a saved key against it.
 */
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { HARNESS_LABELS } from '@shared/agent/types';
import { agentCockpit, useProjectsStore, useSessionStore } from '../providerClient';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { isAgentPane, shownTerminalWindow, terminalMuxWindows } from '../terminal/muxTopologyModel';
import { muxTabActionsFor, type MuxTabActions } from '../terminal/muxTabActions';
import { tabLabelsOf, useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import {
  DEFAULT_TERMINAL_LABEL,
  tabKeyId,
  type TabKey,
  type TabSourceList,
  type TerminalBackendId,
} from './workspaceTabsStore';
import { ipcErrorText } from '../providerClient/ipcError';

export interface TerminalTab {
  key: TabKey & { kind: 'terminal' };
  /** {@link tabKeyId} of `key`: the unit of the saved order and of stored names. */
  id: string;
  label: string;
  /** The backend's own current tab (its active window / active key). */
  active: boolean;
}

export interface TerminalTabsList extends TabSourceList {
  tabs: TerminalTab[];
}

/**
 * What a source can tell of a harness terminal it just opened: `starting` (no outcome yet, or the backend cannot
 * tell), `running`, `failed` (the open was refused or crashed; `detail` says why), `gone` (the tab ended or is no
 * longer listed once it had been, i.e. the process exited).
 */
export interface TerminalHealth {
  state: 'starting' | 'running' | 'failed' | 'gone';
  detail?: string;
}

/** A harness create made a window (it may be running) but its key could not be read back: it cannot be ended by key. */
export class WindowUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WindowUnknownError';
  }
}

export interface TerminalTabsSource {
  readonly backend: TerminalBackendId;
  readonly projectId: string;
  /** Loaded and connected. While false the strip must not prune saved keys. */
  readonly authoritative: boolean;
  /** Current tabs, in the backend's own order, plus `authoritative`. */
  list(): TerminalTabsList;
  /** Make `tabId` (a backend tab id, i.e. `TabKey.id`) the backend's current tab. */
  select(tabId: string): Promise<void>;
  /**
   * Create a tab, optionally in `directory`; resolves to its backend tab id when known. A harness create
   * (`harness`) always resolves to the id it created (also when the tab is not listed yet, or the project
   * changed meanwhile) so the caller can end it again. It rejects only when no tab was created, except
   * {@link WindowUnknownError}: a window exists but its id could not be read.
   */
  create(directory?: string, harness?: HarnessTerminalSpec): Promise<string | null>;
  /** The saved-order id ({@link tabKeyId}) of backend tab id `keyId`, whether or not it is listed yet. */
  tabIdFor?(keyId: string): string;
  /** How a just-opened harness terminal is doing (see {@link TerminalHealth}); absent where the backend cannot tell. */
  health?(keyId: string): TerminalHealth;
  rename(tabId: string, name: string): Promise<void>;
  close(tabId: string): Promise<void>;
  /** Called on any change that can alter `list()`. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** Thrown by an adapter method the strip UI step has not wired yet. */
export class NotWiredError extends Error {
  constructor(backend: TerminalBackendId, method: string) {
    super(`not wired: ${backend}.${method}`);
    this.name = 'NotWiredError';
  }
}

const isConnected = (projectId: string): boolean =>
  useSessionStore.getState().statuses[projectId]?.state === 'connected';

function appLabel(projectId: string, id: string, fallback: string): string {
  return tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId)[id] ?? fallback;
}

function subscribeAll(
  listener: () => void,
  subs: Array<(l: () => void) => () => void>,
): () => void {
  const offs = subs.map((sub) => sub(listener));
  return () => offs.forEach((off) => off());
}

const commonSubs = [
  (l: () => void) => useSessionStore.subscribe(l),
  (l: () => void) => useProjectsStore.subscribe(l),
];

function termKey(
  backend: TerminalBackendId,
  epoch: string,
  id: string,
): TabKey & { kind: 'terminal' } {
  return { kind: 'terminal', backend, epoch, id };
}

function mux(projectId: string, method: string): MuxTabActions {
  const actions = muxTabActionsFor(projectId);
  if (!actions) throw new NotWiredError('mux', `${method} (terminal panel not mounted)`);
  return actions;
}

/**
 * The window that holds daemon pane `paneKey`: from the store, else from a fresh topology read (the panel that
 * created it may not have committed it, e.g. the project changed mid-create). The pane exists; the window id is
 * the saved-order identity of its tab.
 */
async function muxWindowIdOf(projectId: string, paneKey: string): Promise<string> {
  const find = (snapshot: { sessions: Array<{ windows: Array<{ windowId: string; panes: Array<{ key: string }> }> }> }): string | null => {
    for (const session of snapshot.sessions) {
      for (const window of session.windows) if (window.panes.some((p) => p.key === paneKey)) return window.windowId;
    }
    return null;
  };
  const known = find(muxSliceOf(useMuxTopologyStore.getState(), projectId).snapshot);
  if (known) return known;
  const snapshot = await agentCockpit.muxSessions.topology(projectId).catch((e: unknown) => {
    throw new WindowUnknownError(`the daemon topology could not be read: ${ipcErrorText(e)}`);
  });
  useMuxTopologyStore.getState().commit(projectId, snapshot);
  const found = find(snapshot);
  if (!found) throw new WindowUnknownError('the new terminal window is not in the daemon topology');
  return found;
}

/** Cockpit-mux: the active daemon session's windows from `muxTopologyStore`. */
export function muxTabsSource(projectId: string): TerminalTabsSource {
  const slice = () => muxSliceOf(useMuxTopologyStore.getState(), projectId);
  return {
    backend: 'mux',
    projectId,
    get authoritative() {
      return slice().loaded && isConnected(projectId);
    },
    list() {
      const { snapshot } = slice();
      const session =
        snapshot.sessions.find((s) => s.sessionId === snapshot.activeSessionId) ??
        snapshot.sessions[0];
      // An agent-only window is that agent's own tab (the agent source), not a terminal tab.
      const windows = session ? terminalMuxWindows(session) : [];
      // The active terminal tab is the window the terminal body shows (the daemon's active window may be agent-only).
      const shown = shownTerminalWindow(session)?.windowId;
      const tabs = windows.map((w) => {
        const key = termKey('mux', snapshot.epoch, w.windowId);
        const id = tabKeyId(key);
        return {
          key,
          id,
          // A window the app has no name for, whose first pane runs grok, says so.
          label: appLabel(projectId, id, w.panes[0]?.vendor ? HARNESS_LABELS[w.panes[0].vendor] : DEFAULT_TERMINAL_LABEL),
          active: w.windowId === shown,
        };
      });
      const prefix = 'term:mux:';
      return {
        tabs,
        keys: tabs.map((t) => t.key),
        authoritative: this.authoritative,
        // A daemon restart keeps its window ids under a new topology epoch: a saved tab of an older epoch keeps its
        // slot (and its name) for the window with the same id now.
        rebase: (savedId) => {
          if (!savedId.startsWith(prefix)) return null;
          const rest = savedId.slice(prefix.length);
          const at = rest.indexOf(':');
          if (at < 0 || rest.slice(0, at) === snapshot.epoch) return null;
          const windowId = rest.slice(at + 1);
          return tabs.find((t) => t.key.id === windowId)?.id ?? null;
        },
      };
    },
    // The daemon transactions live in the mounted TerminalPanel (muxTabActions registry).
    select: async (tabId) => mux(projectId, 'select').select(tabId),
    create: async (directory, harness) => {
      // A plain create returns at once (the tab appears with the topology); a harness create waits, so a refusal reaches the caller.
      const actions = mux(projectId, 'create');
      if (harness) {
        const paneKey = await actions.create(directory, harness);
        if (!paneKey) throw new Error('the terminal window was not created');
        return muxWindowIdOf(projectId, paneKey);
      }
      void actions.create(directory);
      return null;
    },
    tabIdFor: (keyId) => tabKeyId(termKey('mux', slice().snapshot.epoch, keyId)),
    health(keyId) {
      const { snapshot } = slice();
      for (const session of snapshot.sessions) {
        const window = session.windows.find((w) => w.windowId === keyId);
        if (!window) continue;
        // An agent pane has no process (the daemon never reports it exited): a window of agent panes only is not gone.
        const terminals = window.panes.filter((p) => !isAgentPane(p));
        if (terminals.length > 0 && terminals.every((p) => p.exited)) return { state: 'gone', detail: 'the process exited' };
        return { state: 'running' };
      }
      return { state: 'gone', detail: 'the window is no longer listed' };
    },
    close: async (tabId) => mux(projectId, 'close').close(tabId),
    rename: async (tabId, name) => {
      const key = termKey('mux', slice().snapshot.epoch, tabId);
      useTerminalTabLabelsStore.getState().rename(projectId, tabKeyId(key), name);
    },
    subscribe: (listener) =>
      subscribeAll(listener, [
        ...commonSubs,
        (l) => useMuxTopologyStore.subscribe(l),
        (l) => useTerminalTabLabelsStore.subscribe(l),
      ]),
  };
}

/** The adapter for the project's home terminal tabs (the cockpit mux, the only terminal backend). */
export function terminalTabsSource(projectId: string): TerminalTabsSource {
  return muxTabsSource(projectId);
}

/**
 * A new terminal, created by main (docs/design/unified-tabs.md "Creating a tab"): the renderer asks
 * `windows:create` for a terminal on a host in a folder; main checks the request, connects the host, creates the
 * window and answers with it. The renderer then only shows what the answer names: no terminal is created here, no
 * mounted body is needed, and nothing waits for a listing.
 *
 * Showing it is store-only:
 * - the pane key main answered joins the scope's terminal list (so its view mounts and attaches the pane main
 *   created, exactly as for a pane listed after a restart) and is marked as the app's own key;
 * - the scope's topology is read once, so the window is in the strip's model now and not at the next poll;
 * - on a host other than the project folder's, the answer's window record is listed at once (its attachment's
 *   body mounts from it) and the records are read again in the background.
 *
 * With `harnessTerminal` the window runs that harness session (the New agent dialog's "Open in terminal" when the
 * shown project has no window to open one next to).
 *
 * Nothing here persists anything, and nothing is touched once the user left the project the create was for: the
 * window exists on its host and is listed when the project is shown again.
 */
import type { MuxTopologySnapshot } from '@shared/providers/types';
import type { WindowCreateRequest } from '@shared/windows';
import { agentCockpit } from '../providerClient';
import { muxBookkeeping, muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { tabKeyId } from '../workspace/workspaceTabsStore';
import { offHomeTabId } from './offHomeTabs';
import { refreshTerminalFolders } from './terminalFoldersStore';
import { refreshTerminalWindows, selectTerminalWindows, useTerminalWindowsStore } from './terminalWindowsStore';

export interface CreatedTerminal {
  /** The strip tab of the new terminal; null when it is not known yet (it appears with the next listing). */
  tabId: string | null;
  /** The pane key main created it under. */
  terminalId: string;
  /** The terminal scope it runs in (the project id on the project folder's host). */
  scopeId: string;
  hostId: string;
  /** The folder as its host resolved it. */
  directory: string;
}

export type CreateTerminalOutcome = { ok: true; created: CreatedTerminal } | { ok: false; message: string };

/** The daemon window that holds pane `key`. */
function windowOfKey(snapshot: MuxTopologySnapshot, key: string): string | null {
  for (const session of snapshot.sessions) {
    for (const window of session.windows) if (window.panes.some((p) => p.key === key)) return window.windowId;
  }
  return null;
}

/** The strip tab of the home daemon window that holds pane `key`, or null while no window does. */
function homeTabOf(snapshot: MuxTopologySnapshot, key: string): string | null {
  const windowId = windowOfKey(snapshot, key);
  return windowId ? tabKeyId({ kind: 'terminal', backend: 'mux', epoch: snapshot.epoch, id: windowId }) : null;
}

/**
 * Ask main for a terminal of `projectId` on `hostId` in `directory` and show it. `stillShown` says whether the
 * project the create was for is still the one on screen (checked after every await). A refusal is main's sentence.
 */
export async function createTerminalAt(
  projectId: string,
  hostId: string,
  directory: string,
  stillShown: () => boolean,
  harnessTerminal?: WindowCreateRequest['harnessTerminal'],
): Promise<CreateTerminalOutcome> {
  const result = await agentCockpit.windows.create({
    projectId,
    hostId,
    kind: 'terminal',
    directory,
    ...(harnessTerminal ? { harnessTerminal } : {}),
  });
  if (!result.ok) return { ok: false, message: result.message };
  const key = result.terminalId;
  if (!key) return { ok: false, message: 'The terminal was not opened.' };
  const { scopeId } = result;
  const created: CreatedTerminal = { tabId: null, terminalId: key, scopeId, hostId: result.hostId, directory: result.directory };
  if (!stillShown()) return { ok: true, created };
  const offHome = scopeId !== projectId;
  if (offHome) {
    useTerminalWindowsStore.getState().open(projectId, { scopeId, hostId: result.hostId, directory: result.directory });
    if (result.window) useTerminalWindowsStore.getState().add(projectId, result.window);
  }
  // The key is the app's own from here on (never handed out again), and its view may mount.
  muxBookkeeping(scopeId).issuedKeys.add(key);
  useTerminalsStore.getState().addExisting(key, scopeId);
  // The terminal exists whatever this read does: a failed read only leaves its tab to the next listing.
  const snapshot = await Promise.resolve()
    .then(() => agentCockpit.muxSessions.topology(scopeId))
    .catch(() => null);
  if (!stillShown()) return { ok: true, created };
  if (snapshot) useMuxTopologyStore.getState().commit(scopeId, snapshot);
  if (offHome) {
    void refreshTerminalWindows(projectId);
    return { ok: true, created: { ...created, tabId: result.window ? offHomeTabId(result.window) : null } };
  }
  void refreshTerminalFolders(projectId);
  return { ok: true, created: { ...created, tabId: snapshot ? homeTabOf(snapshot, key) : null } };
}

/**
 * The strip tab of a created terminal whose tab was not known when main answered (the read after the create
 * failed), once a listing names it: the project's topology for the project folder's host, main's window records
 * for another host. Null when no listing named it within `ms`.
 */
export function tabWhenListed(projectId: string, created: CreatedTerminal, ms: number): Promise<string | null> {
  const read = (): string | null => {
    if (created.scopeId === projectId) return homeTabOf(muxSliceOf(useMuxTopologyStore.getState(), projectId).snapshot, created.terminalId);
    const record = selectTerminalWindows(projectId)(useTerminalWindowsStore.getState()).find(
      (w) => w.scopeId === created.scopeId && w.backendRef === created.terminalId,
    );
    return record ? offHomeTabId(record) : null;
  };
  return new Promise((resolve) => {
    let settled = false;
    const subscriptions: Array<() => void> = [];
    const finish = (tabId: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const off of subscriptions) off();
      resolve(tabId);
    };
    const check = (): void => {
      const tabId = read();
      if (tabId) finish(tabId);
    };
    const timer = setTimeout(() => finish(null), ms);
    subscriptions.push(useMuxTopologyStore.subscribe(check), useTerminalWindowsStore.subscribe(check));
    check();
  });
}

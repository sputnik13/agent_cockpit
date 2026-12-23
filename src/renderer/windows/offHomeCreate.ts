/**
 * Creating a terminal window on a host other than the project's home (step 4, P4.5). Main has already attached the
 * host (`windows:create` answered `ok` with the scope id); the renderer then creates the window through the
 * attachment's own mounted body (its mux tab actions, registered under the scope id), and main records it on the
 * scope's next topology listing. The tab appears once the record does.
 *
 * Nothing here persists anything: the attachment is remembered in `terminalWindowsStore.opened` only so its body
 * mounts before main has a record for it.
 */
import type { TerminalWindowInfo } from '@shared/windows';
import { muxTabActionsFor, type MuxTabActions } from '../terminal/muxTabActions';
import { refreshTerminalWindows, useTerminalWindowsStore, type OpenedScope } from './terminalWindowsStore';
import { offHomeTabId } from './offHomeTabs';

/** How long the attachment's body may take to mount and register its actions. */
const MOUNT_WAIT_MS = 4000;
/** How long main may take to record the created window (its body lists the topology every half second). */
const RECORD_WAIT_MS = 6000;
const STEP_MS = 100;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(read: () => T | null | undefined, ms: number): Promise<T | null> {
  for (let waited = 0; ; waited += STEP_MS) {
    const found = read();
    if (found !== null && found !== undefined) return found;
    if (waited >= ms) return null;
    await sleep(STEP_MS);
  }
}

/** The record of the window whose first terminal pane is `key`, among the project's records. */
const recordOfKey = (projectId: string, scopeId: string, key: string): TerminalWindowInfo | null =>
  (useTerminalWindowsStore.getState().byProject[projectId] ?? []).find((w) => w.scopeId === scopeId && w.backendRef === key) ??
  null;

/**
 * Create a window in attachment `scope` of `projectId` (its first, or another next to the body's current window) and
 * resolve to its strip tab id once main recorded it; null when the window was created but main has not recorded it
 * in time (the tab appears when it does). Rejects when the attachment's body never mounted or the create failed.
 */
export async function createOffHomeTerminal(projectId: string, scope: OpenedScope): Promise<string | null> {
  useTerminalWindowsStore.getState().open(projectId, scope);
  const actions = await waitFor<MuxTabActions>(() => muxTabActionsFor(scope.scopeId), MOUNT_WAIT_MS);
  if (!actions) throw new Error('The terminal on that host did not open. Try again in a moment.');
  const key = await actions.create(scope.directory);
  if (!key) throw new Error('The new window could not be created on that host.');
  let lastRead = -Infinity;
  const record = await waitFor(() => {
    const found = recordOfKey(projectId, scope.scopeId, key);
    if (found) return found;
    // `evt:windows-changed` re-reads the records; a read every half second covers a missed event.
    const now = Date.now();
    if (now - lastRead >= 500) {
      lastRead = now;
      void refreshTerminalWindows(projectId);
    }
    return null;
  }, RECORD_WAIT_MS);
  return record ? offHomeTabId(record) : null;
}

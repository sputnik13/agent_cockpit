/**
 * Strip tabs for a project's terminal windows on hosts other than its home (step 4, P4.5).
 *
 * Such a tab's key is `term:host:<hostId>:<recordId>`: the window RECORD's id (minted by main, stable across daemon
 * restarts and reconnects), never a scope id and never a daemon window id (window ids repeat across daemons). That id
 * is what the saved strip order, the active tab and the user's name for the tab are stored under, like any tab id.
 * The window it shows is found in the attachment's mux topology (`muxTopologyStore` under the record's scope id) as
 * the window holding the record's first terminal pane (`backendRef`).
 */
import type { TerminalWindowInfo } from '@shared/windows';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { tabKeyId, type TabKey } from '../workspace/workspaceTabsStore';

/** The tab-key backend of an off-home window. */
export const OFF_HOME_BACKEND = 'host' as const;
const PREFIX = `term:${OFF_HOME_BACKEND}:`;

/** Whether a strip tab id names an off-home terminal window. */
export const isOffHomeTabId = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith(PREFIX);

export function offHomeTabKey(w: Pick<TerminalWindowInfo, 'id' | 'hostId'>): TabKey & { kind: 'terminal' } {
  return { kind: 'terminal', backend: OFF_HOME_BACKEND, epoch: w.hostId, id: w.id };
}

export const offHomeTabId = (w: Pick<TerminalWindowInfo, 'id' | 'hostId'>): string => tabKeyId(offHomeTabKey(w));

/** The record an off-home tab id names, among the project's records. */
export function recordOfTab(records: readonly TerminalWindowInfo[], id: string | null | undefined): TerminalWindowInfo | null {
  if (!isOffHomeTabId(id)) return null;
  return records.find((w) => offHomeTabId(w) === id) ?? null;
}

/** The daemon window of a record in its attachment's topology: the window holding its first terminal pane. */
export function windowIdOfRecord(snapshot: MuxTopologySnapshot, record: Pick<TerminalWindowInfo, 'backendRef'>): string | null {
  if (!record.backendRef) return null;
  for (const session of snapshot.sessions) {
    for (const window of session.windows) if (window.panes.some((p) => p.key === record.backendRef)) return window.windowId;
  }
  return null;
}

/** The default label of an off-home window: its title, else its directory's basename. */
export function offHomeLabel(w: Pick<TerminalWindowInfo, 'title' | 'directory'>): string {
  if (w.title) return w.title;
  const base = w.directory.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
  return base || 'Terminal';
}

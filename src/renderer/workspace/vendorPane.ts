import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import type { AwayTerminal } from './terminalInput';
import type { TabKey } from './workspaceTabsStore';

/**
 * Whether the pane a hand-off would type into (the window's active one) runs a vendor CLI: such a tab is not offered.
 * `away` names a window of another presence by its pane key.
 */
export function isVendorTab(projectId: string, tab: TabKey & { kind: 'terminal' }, away?: AwayTerminal): boolean {
  const { snapshot } = muxSliceOf(useMuxTopologyStore.getState(), away?.scopeId ?? projectId);
  const window = snapshot.sessions
    .flatMap((s) => s.windows)
    .find((w) => (away ? w.panes.some((p) => p.key === away.paneKey) : w.windowId === tab.id));
  return !!(window?.panes.find((p) => p.paneId === window.activePaneId) ?? window?.panes[0])?.vendor;
}

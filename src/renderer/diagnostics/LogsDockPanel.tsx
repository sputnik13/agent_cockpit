import { useEffect } from 'react';
import { acquireLogsSync } from '../providerClient/logsStore';
import { LogViewerBody } from './LogViewerBody';

/** The docked Logs panel's id and title, for the workspace's panel registry and the Panels menu. */
export const LOGS_PANEL_ID = 'logs';
export const LOGS_PANEL_TITLE = 'Logs';

/**
 * Logs docked as a panel of the main window (docs/design/ui-ux-revamp.md, "Logs redesign": one view, two homes). The
 * same view as the Logs window, with its own filters and Follow; it seeds from main's buffer and follows live
 * entries while mounted, and its keys act inside the panel only. Registering it as a Dockview panel (the registry in
 * workspace/panels.tsx, the Panels menu and the layout migration) is the workspace's change; this is the body.
 */
export function LogsDockPanel(): JSX.Element {
  useEffect(() => acquireLogsSync(), []);
  return <LogViewerBody home="panel" />;
}

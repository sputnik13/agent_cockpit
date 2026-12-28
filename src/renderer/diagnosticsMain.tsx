import { createRoot } from 'react-dom/client';
import { initLogsSync } from './providerClient/logsStore';
import { LogViewerBody } from './diagnostics/LogViewerBody';
import { applyAppearance, applyInitialScheme } from './settings/appearance';
import { initUserSchemes } from './settings/userSchemesStore';
import { initHostsSync } from './hosts/hostsStore';
import { Toaster } from './ui/Toast';

// The Logs window. Seed the main buffer and subscribe to live entries. No
// cockpit/provider/session/terminal stores are initialised here: this renderer only
// handles logs, plus the hosts list for its host strip (read-only).
initLogsSync();

// The colour scheme and font follow the settings, like the main window (main
// sends every window the settings when they change). Until they load, the page
// paints in the scheme main named when it created the window.
applyInitialScheme();
initUserSchemes();
// The host strip (package 15): the hosts list, kept current by main's host changes (sent to this window too).
initHostsSync();
void Promise.resolve()
  .then(() => window.api.settings.get())
  .then(applyAppearance)
  .catch(() => undefined);
window.api.events.onSettingsChanged(applyAppearance);

const container = document.getElementById('root');
if (!container) throw new Error('logs-renderer: #root not found');

createRoot(container).render(
  <>
    <LogViewerBody />
    <Toaster />
  </>,
);

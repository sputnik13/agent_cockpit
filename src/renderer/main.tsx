import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyInitialScheme } from './settings/appearance';
import { initUserSchemes } from './settings/userSchemesStore';
import { initLogsGoTo } from './diagnostics/logsGoTo';

// Paint in the scheme in force before the settings load (main names it on the window's command line).
applyInitialScheme();
// The user's own scheme files (package 18), read by main; the scheme in force re-applies once they arrive.
initUserSchemes();
// "Go to window" and "Open Hosts" from the Logs window (package 15).
initLogsGoTo();

const container = document.getElementById('root');
if (!container) throw new Error('renderer: #root not found');

// Note: intentionally not wrapped in <StrictMode>. The cockpit holds imperative,
// stateful resources (xterm terminals bound to mux sessions) whose mount/unmount
// drives real session attach/detach; StrictMode's dev-only double-mount leaves a
// stale terminal DOM node capturing input and churns sessions.
createRoot(container).render(<App />);

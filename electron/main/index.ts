// MUST stay the FIRST import: it scrubs the OUTER cockpit app's callback variables
// from process.env as it is evaluated, before any other module of the app is (this
// app is routinely launched from inside a cockpit pane). Logged in whenReady, once
// the log sink exists. See callback/startupScrub.ts.
import { scrubbedCallbackEnv } from './callback/startupScrub';
import { app, BrowserWindow, crashReporter, dialog, powerMonitor } from 'electron';
import { createMainWindow, createLogsWindow } from './window';
import { watchWindowScheme } from './windowScheme';
import { setupSecurity } from './security';
import { closeDb, getDb } from './store/sqlite';
import { backupFailureDialog, openStoreWithRetry } from './store/openStore';
import { disposeIpcResources, registerIpc } from './ipc';
import { createHostsService, registerHostsIpc } from './hosts';
import { createLocationService } from './locations';
import { homeLocationOfSpec } from './locations/hostIds';
import { getProject } from './store/projects';
import { windowLocationOf } from '@shared/hostProject/panelLocation';
import { Channels } from '@shared/ipc/channels';
import { agentManager, agentWindows, attentionLedger, namedAgentWindowInfos, setAgentHostAddresses, setAgentHostNames } from './agent';
import { registerWindowsIpc } from './agent/windowsIpc';
import { createTerminalWindows, registerWindowsCreateIpc } from './windows';
import { registerWindowMoveIpc } from './windows/moveIpc';
import { createWindowMoveDeps } from './windows/moveWiring';
import { callbackBroker, sessionManager } from './providers';
import { stopLocalMuxOwners } from './providers/local/mux';
import { startSessionReaper, type SessionReaperHandle } from './providers/sessionReaper';
import { configPath, loadSettings, readStoredSettings, saveSettings } from './config';
import { autoDefaultMarkerOn, migrateAgentPermissionDefaults } from './agent/permissionDefaultsMigration';
import { installApplicationMenu, isMainWindowPredicate } from './menu';
import { bootstrapPath } from './pathBootstrap';
import { developmentAppIcon } from './appIcon';
import { logger } from './logger';
import { initLogFileSink } from './logFileSink';
import { setLogFileLocation } from './logFiles';
import { createLogsWindowController } from './logsWindow';
import { loadUserSchemes, userSchemesDir } from './userSchemes';
import { registerUserSchemesIpc } from './userSchemesIpc';
import { writeFileSync } from 'node:fs';
import { registerGhosttyWasmHandler, registerGhosttyWasmScheme } from './ghosttyWasm';
import { applyRunLogsDir, createIsolatedQuitGate, readIsolatedRun } from './isolatedRun';
import { abandonStartup, claimSingleInstance } from './singleInstance';

registerGhosttyWasmScheme();

// Start the native crash reporter as the FIRST thing at module load — before
// app.whenReady and before any significant work — so a native (non-JS)
// main-process fault is captured as a minidump. The v0.1.15 crash was an
// intentional V8/cppgc fatal abort (EXC_BREAKPOINT / brk 0) that no JS handler
// (uncaughtException et al.) can ever catch; crashReporter is the only seam that
// yields a dump for that class of fault. uploadToServer stays false — dumps are
// kept locally under app.getPath('crashDumps') and never sent anywhere. This is
// a DISTINCT seam from the whenReady PATH bootstrap; it must run at module load,
// while bootstrapPath() stays the first step INSIDE whenReady (see below).
crashReporter.start({ uploadToServer: false, compress: true });

let mainWindow: BrowserWindow | null = null;
let sessionReaper: SessionReaperHandle | null = null;

// One app process per profile (Electron keys the lock by userData, so an isolated
// run with its own --user-data-dir is unaffected). A later launch on this profile
// focuses this one's window and quits here, before it opens a window, the store or
// any session: two processes on one profile reverted each other's settings. See
// singleInstance.ts. Everything below that starts work checks `primaryInstance`.
const primaryInstance = claimSingleInstance(app, {
  mainWindow: () => mainWindow,
  log: (level, message) => logger[level](message, 'app'),
});

// The dev launcher keeps electron-vite alive for hot reload. Let its process
// guardian know when the Electron main process has actually exited so it can
// stop the otherwise-idle Vite/supervisor processes too. The marker is in a
// unique per-run temp directory and is not used by normal packaged launches.
const devAppExitFile = process.env['AC_DEV_APP_EXIT_FILE'];
if (devAppExitFile) {
  process.once('exit', () => {
    try {
      writeFileSync(devAppExitFile, 'exited\n');
    } catch (error) {
      console.error('[dev-lifecycle] failed to notify launcher of app exit:', error);
    }
  });
}

// Defense in depth: a late async emit (e.g. a terminal chunk arriving during
// window teardown) must never take down the whole process. Route through the
// logger (so it lands in the persisted on-disk log, not just the invisible
// unified log on a Dock launch) in ADDITION to console for dev. Note: this
// CANNOT catch a native brk 0 — that limitation is inherent; crashReporter above
// covers the native case.
process.on('uncaughtException', (err) => {
  logger.error(
    `uncaughtException: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    'main',
  );
  console.error('[main:uncaughtException]', err);
});

// An unhandled promise rejection is the async twin of uncaughtException; persist
// it the same way so a rejected provider/IPC promise leaves a breadcrumb.
process.on('unhandledRejection', (reason) => {
  logger.error(
    `unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
    'main',
  );
  console.error('[main:unhandledRejection]', reason);
});

// A child process (GPU, utility, pty host, network service, …) dying is often
// the leading edge of a bigger failure and otherwise leaves no JS-visible trace.
// Persist it via the logger so the next crash timeline has the breadcrumb.
app.on('child-process-gone', (_e, details) => {
  logger.error(
    `child-process-gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`,
    'child-process',
  );
  console.error('[main:child-process-gone]', details);
});

/** An isolated development or test run (isolatedRun.ts): it stops the agent hosts it started when it quits. Read
 *  once, here, before anything is spawned: the marker is then removed from this process's environment. */
const isolatedRun = readIsolatedRun({ env: process.env });

// Resolve where the persisted log file lives. An isolated run, or one given its
// own profile with --user-data-dir, keeps its logs under that profile (and tells
// Electron, so every 'logs' path follows): a test launch never appends to the
// real app's logs. Called only inside whenReady (app paths are ready by then).
function resolveLogsDir(): string {
  return applyRunLogsDir(app, isolatedRun);
}

// The Logs window (one at a time; "Show in Logs" opens it already filtered).
const logsWindow = createLogsWindowController(createLogsWindow);

app.whenReady().then(() => {
  if (!primaryInstance) return;
  // Restore a realistic PATH BEFORE anything spawns br or a harness by bare name. A
  // Dock/Finder launch inherits launchd's minimal PATH (no Homebrew / ~/.local/bin),
  // so without this the task detail pane (br) and agent tabs fail to find
  // their tools even though they are installed. See pathBootstrap.ts.
  bootstrapPath();
  // BrowserWindow's icon is ignored by macOS. Set the Dock icon explicitly in
  // development so it matches the packaged app rather than Electron's default.
  const developmentIcon = developmentAppIcon(
    __dirname,
    Boolean(process.env['ELECTRON_RENDERER_URL']),
  );
  if (developmentIcon) app.dock?.setIcon(developmentIcon);
  registerGhosttyWasmHandler();
  // Start persisting the log to disk as early as possible (right after the PATH
  // bootstrap, before any other startup work) so everything from here survives a
  // crash. The sink flushes the current in-memory buffer first, so any entry
  // logged before this point is captured too. It does not spawn, so it does not
  // violate the "no spawn before bootstrapPath" invariant.
  const logSink = initLogFileSink({ dir: resolveLogsDir() });
  setLogFileLocation(logSink.location);
  if (scrubbedCallbackEnv.length > 0) {
    logger.info(`scrubbed inherited callback environment: ${scrubbedCallbackEnv.join(', ')}`, 'callback');
  }
  // Log the resolved crash-dump directory once so the next native crash is
  // findable. crashReporter.start() ran at module load; this only reports where
  // its minidumps land.
  logger.info(`crash dumps: ${app.getPath('crashDumps')}`, 'crash');
  // Power-transition breadcrumbs. The v0.1.15 crash correlated with a sleep/wake
  // cycle after ~35h uptime; a persisted wake marker lets the next crash's
  // timeline be tested against a reattach-after-wake hypothesis. powerMonitor is
  // only valid after the app is ready, hence registered here in whenReady.
  powerMonitor.on('suspend', () => logger.info('system suspend', 'power'));
  powerMonitor.on('resume', () => logger.info('system resume', 'power'));
  setupSecurity();
  installApplicationMenu(isMainWindowPredicate(() => mainWindow));
  // User-made colour schemes (package 18): read before the settings, so a stored user scheme resolves (and its
  // window background paints) from the first window. Read-only; a bad file is logged and skipped.
  const schemesDir = userSchemesDir(app.getPath('userData'));
  const userSchemes = loadUserSchemes(schemesDir);
  // Resolve whether this is a fresh or established profile before getDb()
  // creates store.db (it decides the renderer default); a truly fresh profile
  // persists its defaults in config.json.
  loadSettings();
  // Open + migrate the app-local store. The first start of a build with the host/project model backs the
  // store up first; a failed backup asks Retry or Quit and migrates nothing (store/backup.ts).
  openStoreWithRetry(getDb, backupFailureDialog((options) => dialog.showMessageBoxSync(options)));
  // Once per profile: a stored Ask default of an earlier build becomes Auto, backed up first. Here because it needs
  // the store (its marker) and the single-instance lock, and before anything can start an agent session.
  migrateAgentPermissionDefaults({
    marker: autoDefaultMarkerOn(getDb()),
    config: { path: configPath, readStored: readStoredSettings, save: saveSettings },
    log: (level, message) => logger[level](message, 'settings'),
  });
  // First-class hosts (Hosts dialog, host chips): derived from the projects and their windows on other hosts. An
  // address edit rewrites projects: the windows re-read them, and the inbox's coverage line names them anew.
  const hostsService = createHostsService(() => {
    const at = new Date().toISOString();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtProjectsChanged, { at });
    }
    attentionLedger.refresh();
  });
  // A project's agents on a host other than its folder's are remembered under that host's listed address.
  setAgentHostAddresses((hostId) => hostsService.list().find((h) => h.hostId === hostId)?.addressFields ?? null);
  // A refused start names the host it was refused on (a Claude CLI that is missing or too old there).
  setAgentHostNames((hostId) => hostsService.list().find((h) => h.hostId === hostId)?.name ?? null);
  const projectsChanged = (): void => {
    const at = new Date().toISOString();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtProjectsChanged, { at });
    }
    attentionLedger.refresh();
  };
  // Windows on other hosts: terminal records and the New window request; a change goes to the main window.
  const terminalWindows = createTerminalWindows(
    hostsService,
    (projectId) => {
      const win = mainWindow;
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtWindowsChanged, { projectId });
    },
    projectsChanged,
  );
  registerIpc(
    () => mainWindow,
    logsWindow,
    createLocationService(),
    {
      db: getDb,
      followTerminalCwd: () => loadSettings().followTerminalCwd === true,
      homeOf: homeLocationOfSpec,
    },
    terminalWindows.recorder,
  );
  registerWindowsCreateIpc({
    ...terminalWindows.deps,
    recorder: terminalWindows.recorder,
    folderCheck: terminalWindows.folderCheck,
    recentFolders: terminalWindows.recentFolders,
  });
  // Moving windows between projects, projects as names, orphans.
  registerWindowMoveIpc(
    createWindowMoveDeps({
      hosts: hostsService,
      recorder: terminalWindows.recorder,
      windowsChanged: (projectId) => {
        const win = mainWindow;
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtWindowsChanged, { projectId });
      },
      projectsChanged,
    }),
  );
  registerUserSchemesIpc({
    dir: schemesDir,
    initial: userSchemes,
    broadcast: (state) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtUserSchemes, state);
      }
    },
  });
  // A host change goes to every window: the main window and the Logs window, whose host strip shows each host's
  // state (package 15).
  registerHostsIpc({
    service: hostsService,
    send: (payload) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtHostsChanged, payload);
      }
    },
  });
  // Window records (agent windows): main's memory of each project's tabs; a change goes to the main window.
  registerWindowsIpc({
    registry: agentWindows,
    namedWindows: namedAgentWindowInfos,
    // The location each agent window resolves to, so the panels can follow to exactly what main serves.
    locationOf: (record) => {
      const spec = getProject(record.projectId)?.connection;
      let home = null;
      try {
        home = spec ? homeLocationOfSpec(spec) : null;
      } catch {
        home = null;
      }
      return windowLocationOf(record, home);
    },
    send: (payload) => {
      const win = mainWindow;
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(Channels.evtWindowsChanged, payload);
    },
  });
  // Native window colours follow the colour scheme: after a settings change and a
  // system light/dark switch.
  watchWindowScheme(() => BrowserWindow.getAllWindows());
  // Harness panels: an ended session stays a tab (it can be restarted or closed), so nothing is
  // collected at startup; closing the tab is what removes a session from the helper.
  // Start the idle session reaper (the single periodic main-process timer). It
  // ages out unused remote sessions via SessionManager.close(); the off switch
  // and threshold live in settings (read each sweep).
  sessionReaper = startSessionReaper({ sessionManager, loadSettings, now: Date.now });
  mainWindow = createMainWindow();
  // The attention inbox: the window coming back to the front means the agent tab on screen is being looked at.
  app.on('browser-window-focus', (_e, win) => {
    if (win === mainWindow) attentionLedger.windowFocused();
  });

  mainWindow.on('closed', () => {
    // Close the Logs window when the main window closes to avoid orphans.
    logsWindow.close();
    mainWindow = null;
  });

  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createMainWindow();
    }
  });
}).catch((error: unknown) => {
  // The lock holder must not sit on the profile with no window: later launches would hand over to it.
  console.error('[main] startup failed', error);
  abandonStartup(app, error, (level, message) => logger[level](message, 'app'));
});

// Quit only when the main window has closed (the Logs window closing alone
// should not quit the app). On macOS the existing behavior is preserved: the
// app quits when the main window is gone (single-cockpit model).
app.on('window-all-closed', () => {
  // Only quit when there is no main window left.
  if (!mainWindow || mainWindow.isDestroyed()) {
    app.quit();
  }
});

// An isolated run stops the session hosts IT started before it quits, and no
// other; a normal quit never stops one (a host outlives the app).
const isolatedQuitGate = createIsolatedQuitGate({
  isolated: () => isolatedRun,
  ownHostCount: () => agentManager.ownCount(),
  stopOwnHosts: () => agentManager.stopAllOwn(),
  quit: () => app.quit(),
});
app.on('before-quit', (e) => {
  if (!primaryInstance) return;
  isolatedQuitGate(e);
});

app.on('will-quit', () => {
  // A handed-over launch started nothing, so it has nothing to stop (and must not
  // touch the running instance's sockets or store).
  if (!primaryInstance) return;
  // Stop the reaper BEFORE closeAll so no sweep runs during teardown (FR7).
  sessionReaper?.stop();
  sessionReaper = null;
  stopLocalMuxOwners();
  // Harness panels (experimental): only detach. The session hosts are detached and keep running.
  agentManager.detachAll();
  disposeIpcResources();
  void sessionManager.closeAll();
  // Backstop (idempotent): closeAll stops each session's callback socket through its
  // hooks; this also takes down any listener a session no longer references.
  void callbackBroker.stopAll();
  closeDb();
});

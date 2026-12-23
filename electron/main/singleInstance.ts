/**
 * One app process per profile (docs/ARCHITECTURE.md "Single instance per profile").
 *
 * Electron's single-instance lock is keyed by the `userData` directory, so two
 * processes on the SAME profile (a second `npm run dev` from another worktree, a
 * second launch of the packaged app) collide and the later one hands over to the
 * first: it focuses the first one's window and quits before it opens a window,
 * the store or any session. Two processes on one profile otherwise share
 * `config.json`, `store.db` and the agent records, and the later one's settings
 * writes reverted the earlier one's terminal backend. An isolated run passes its
 * own `--user-data-dir` (dev:isolated, the e2e and verify scripts), which is a
 * different lock, so it still starts beside the normal app.
 *
 * The lock must be requested after anything that changes `userData` (nothing
 * does: `--user-data-dir` is applied by Electron before the main script runs)
 * and before `whenReady` work starts.
 */

/** What the lock needs from Electron's `app`. */
export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean;
  getPath(name: 'userData'): string;
  on(event: 'second-instance', listener: () => void): unknown;
  quit(): void;
}

/** What focusing needs from the main window. */
export interface FocusableWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

export interface SingleInstanceDeps {
  /** The main window, when there is one. */
  mainWindow: () => FocusableWindow | null;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * Bring the running instance's main window forward (a later launch on this profile asked for it). Safe with no
 * window, a destroyed one (between close and quit), or one that throws: a launch must never take down the app
 * that is already running.
 */
export function focusExistingWindow(deps: SingleInstanceDeps): void {
  try {
    const win = deps.mainWindow();
    if (!win || win.isDestroyed()) {
      deps.log('info', 'another launch on this profile was handed over; no window to focus yet');
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    deps.log('info', 'another launch on this profile was handed over; focused the main window');
  } catch (error) {
    deps.log('warn', `another launch on this profile was handed over; focusing the main window failed: ${String(error)}`);
  }
}

/**
 * Take the profile's lock. True: this is the instance for the profile, and a later launch focuses its window.
 * False: another instance holds it; this one logs why and quits (the caller must start nothing else).
 */
export function claimSingleInstance(app: SingleInstanceApp, deps: SingleInstanceDeps): boolean {
  if (!app.requestSingleInstanceLock()) {
    deps.log(
      'info',
      `another Agent Cockpit is already running on the profile ${app.getPath('userData')}; ` +
        'handed over to it and quitting (use dev:isolated or --user-data-dir for a second instance)',
    );
    app.quit();
    return false;
  }
  app.on('second-instance', () => focusExistingWindow(deps));
  return true;
}

/** What giving up a failed startup needs from Electron's `app`. */
export interface StartupFailureApp {
  releaseSingleInstanceLock(): void;
  quit(): void;
}

/**
 * The instance holding the profile's lock failed to start (its `whenReady` work threw). Without this it would
 * keep the lock with no window, and every later launch on the profile would hand over to it and quit. Log the
 * failure, release the lock and quit, so the next launch starts.
 */
export function abandonStartup(
  app: StartupFailureApp,
  error: unknown,
  log: (level: 'error', message: string) => void,
): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  log('error', `startup failed; releasing the profile and quitting so the next launch can start: ${detail}`);
  try {
    app.releaseSingleInstanceLock();
  } catch (releaseError) {
    log('error', `releasing the profile lock failed (it is released when this process exits): ${String(releaseError)}`);
  }
  app.quit();
}

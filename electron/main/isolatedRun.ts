/**
 * Whether this app process is an isolated development or test run, and where such a run keeps its log files
 * (docs/BUILD.md "Running an isolated instance").
 *
 * An isolated run is started by an isolation launcher (`bin/run-isolated`, `npm run dev:isolated`, the e2e and
 * supervisor harnesses) with its own temporary profile and mux home. On quit it stops the agent session hosts it
 * started itself, and no others.
 *
 * The marker is `AC_ISOLATED_RUN=1` together with a non-empty `COCKPIT_MUX_HOME`. Every isolated launcher sets a
 * private mux home, so the marker ALONE in a user's environment never makes a run isolated. That is all the pair
 * guarantees: whether a run is isolated is decided only by the environment it starts with, so `npm run dev` and the
 * packaged app are isolated only if they start with the pair. `scripts/run-dev.mjs` removes the marker for
 * `npm run dev`; a packaged app started from a shell that carries the pair is isolated. Main reads the marker once
 * ({@link readIsolatedRun}) and removes `AC_ISOLATED_RUN` from its own environment, so nothing it starts (the mux
 * daemon, the panes, the agent hosts, an app launched from a pane) inherits it; `COCKPIT_MUX_HOME` is kept (the mux
 * needs it). `COCKPIT_MUX_EPHEMERAL` is a different thing (the run's mux daemon ends with the app) and is not read
 * here. Nothing else marks a run isolated: no other variable and no command-line switch.
 */
import { join } from 'node:path';

/** The environment variable an isolation launcher sets to `1`. */
export const ISOLATED_RUN_ENV = 'AC_ISOLATED_RUN';

export interface IsolatedRunInputs {
  env: NodeJS.ProcessEnv;
}

/** True only for a run an isolation launcher started (see the module comment). */
export function isIsolatedRun({ env }: IsolatedRunInputs): boolean {
  const muxHome = env['COCKPIT_MUX_HOME'];
  return env[ISOLATED_RUN_ENV] === '1' && typeof muxHome === 'string' && muxHome.trim() !== '';
}

/**
 * Where the log files of this run go: under the run's own profile when it is isolated or was given a profile with
 * `--user-data-dir`, so a test or isolated launch never appends to the logs of the user's real app; otherwise null
 * (Electron's own logs directory).
 */
export function runLogsDir(opts: { isolated: boolean; explicitUserDataDir: boolean; userDataDir: string }): string | null {
  return opts.isolated || opts.explicitUserDataDir ? join(opts.userDataDir, 'logs') : null;
}

/**
 * Decide once whether this run is isolated, then remove `AC_ISOLATED_RUN` from `inputs.env` so no process this run
 * starts inherits it. Call it once, at main's module load, before anything is spawned.
 */
export function readIsolatedRun(inputs: IsolatedRunInputs): boolean {
  const isolated = isIsolatedRun(inputs);
  delete inputs.env[ISOLATED_RUN_ENV];
  return isolated;
}

/** The part of Electron's `app` that the logs-path decision uses. */
export interface LogsPathApp {
  commandLine: { hasSwitch(name: string): boolean };
  getPath(name: 'userData' | 'logs'): string;
  setAppLogsPath(path: string): void;
}

/**
 * The directory the persisted log goes to. A run with its own logs directory ({@link runLogsDir}) also tells
 * Electron (`setAppLogsPath`), so every 'logs' path follows it; otherwise Electron's per-app logs directory, or
 * `userData/logs` when that is unavailable. Call only once the app is ready (app paths are set by then).
 */
export function applyRunLogsDir(app: LogsPathApp, isolated: boolean): string {
  const own = runLogsDir({
    isolated,
    explicitUserDataDir: app.commandLine.hasSwitch('user-data-dir'),
    userDataDir: app.getPath('userData'),
  });
  if (own) {
    app.setAppLogsPath(own);
    return own;
  }
  try {
    return app.getPath('logs');
  } catch {
    return join(app.getPath('userData'), 'logs');
  }
}

export interface IsolatedQuitGateDeps {
  /** This run is isolated. */
  isolated: () => boolean;
  /** How many agent session hosts this run started itself and still runs. */
  ownHostCount: () => number;
  /** Stop exactly those hosts. */
  stopOwnHosts: () => Promise<void>;
  /** Quit the app again once they are stopped. */
  quit: () => void;
  /** Upper bound on the wait for the stop (ms). */
  boundMs?: number;
}

/** What a `before-quit` handler needs of the event. */
export interface QuitEvent {
  preventDefault(): void;
}

/**
 * The `before-quit` handler: an isolated run that still runs agent hosts it started holds the quit ONCE, stops
 * those hosts (bounded, a failed stop counts as done), then quits again; that second quit, a normal run, and an
 * isolated run with none of its own hosts pass straight through. A normal quit never stops a host (a host outlives
 * the app).
 */
export function createIsolatedQuitGate(deps: IsolatedQuitGateDeps): (e: QuitEvent) => void {
  let stopped = false;
  return (e) => {
    if (stopped || !deps.isolated() || deps.ownHostCount() === 0) return;
    stopped = true;
    e.preventDefault();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deps.boundMs ?? 20_000);
    });
    void Promise.race([deps.stopOwnHosts().catch(() => undefined), bounded]).finally(() => {
      clearTimeout(timer);
      deps.quit();
    });
  };
}

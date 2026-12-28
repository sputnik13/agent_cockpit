import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ISOLATED_RUN_ENV,
  applyRunLogsDir,
  createIsolatedQuitGate,
  isIsolatedRun,
  readIsolatedRun,
  runLogsDir,
  type IsolatedQuitGateDeps,
  type LogsPathApp,
} from './isolatedRun';

describe('isIsolatedRun', () => {
  it('is true for the marker together with a non-empty mux home', () => {
    expect(isIsolatedRun({ env: { [ISOLATED_RUN_ENV]: '1', COCKPIT_MUX_HOME: '/tmp/run/mux' } })).toBe(true);
  });

  it('is false for the marker without a mux home, or with an empty or blank one', () => {
    for (const muxHome of [undefined, '', '   ']) {
      const env: NodeJS.ProcessEnv = { [ISOLATED_RUN_ENV]: '1' };
      if (muxHome !== undefined) env['COCKPIT_MUX_HOME'] = muxHome;
      expect(isIsolatedRun({ env })).toBe(false);
    }
  });

  it('is false for a mux home with no marker, or a marker other than 1', () => {
    expect(isIsolatedRun({ env: { COCKPIT_MUX_HOME: '/tmp/run/mux' } })).toBe(false);
    for (const marker of ['0', 'true', 'yes', '']) {
      expect(isIsolatedRun({ env: { [ISOLATED_RUN_ENV]: marker, COCKPIT_MUX_HOME: '/tmp/run/mux' } })).toBe(false);
    }
  });

  it('is false for a normal development or packaged run (no marker, an ephemeral mux alone)', () => {
    expect(isIsolatedRun({ env: {} })).toBe(false);
    expect(isIsolatedRun({ env: { COCKPIT_MUX_EPHEMERAL: '1' } })).toBe(false);
  });

  it('reads nothing but the marker and the mux home: no other variable can mark a run isolated', () => {
    for (const vars of [{}, { [ISOLATED_RUN_ENV]: '1' }, { [ISOLATED_RUN_ENV]: '1', COCKPIT_MUX_HOME: '/tmp/run/mux' }]) {
      const read = new Set<string>();
      const env = new Proxy<NodeJS.ProcessEnv>(vars, {
        get: (target, name) => {
          if (typeof name === 'string') read.add(name);
          return Reflect.get(target, name);
        },
        has: (target, name) => {
          if (typeof name === 'string') read.add(name);
          return Reflect.has(target, name);
        },
      });
      isIsolatedRun({ env });
      expect([...read].filter((name) => name !== ISOLATED_RUN_ENV && name !== 'COCKPIT_MUX_HOME')).toEqual([]);
    }
  });
});

describe('runLogsDir', () => {
  it('puts the logs under the run profile when the run is isolated or was given its own profile', () => {
    expect(runLogsDir({ isolated: true, explicitUserDataDir: false, userDataDir: '/p' })).toBe(join('/p', 'logs'));
    expect(runLogsDir({ isolated: false, explicitUserDataDir: true, userDataDir: '/p' })).toBe(join('/p', 'logs'));
    expect(runLogsDir({ isolated: true, explicitUserDataDir: true, userDataDir: '/p' })).toBe(join('/p', 'logs'));
  });

  it('leaves a normal run on Electron logs directory', () => {
    expect(runLogsDir({ isolated: false, explicitUserDataDir: false, userDataDir: '/p' })).toBeNull();
  });
});

describe('readIsolatedRun', () => {
  it('decides once and removes the marker from the environment, keeping the mux home', () => {
    const env: NodeJS.ProcessEnv = { [ISOLATED_RUN_ENV]: '1', COCKPIT_MUX_HOME: '/tmp/run/mux' };
    expect(readIsolatedRun({ env })).toBe(true);
    expect(env[ISOLATED_RUN_ENV]).toBeUndefined();
    expect(env['COCKPIT_MUX_HOME']).toBe('/tmp/run/mux');
  });

  it('removes a stray marker of a run that is not isolated too', () => {
    const env: NodeJS.ProcessEnv = { [ISOLATED_RUN_ENV]: '1' };
    expect(readIsolatedRun({ env })).toBe(false);
    expect(ISOLATED_RUN_ENV in env).toBe(false);
  });
});

/** A fake Electron `app` for the logs path. */
function fakeApp(o: { userDataDir?: boolean; logs?: string | null }): LogsPathApp & { set: string[] } {
  const set: string[] = [];
  return {
    set,
    commandLine: { hasSwitch: (name) => name === 'user-data-dir' && o.userDataDir === true },
    getPath: (name) => {
      if (name === 'userData') return '/profile';
      if (o.logs === null) throw new Error('no logs path');
      return o.logs ?? '/electron/logs';
    },
    setAppLogsPath: (path) => {
      set.push(path);
    },
  };
}

describe('applyRunLogsDir', () => {
  it('an isolated run moves Electron logs path under its profile and logs there', () => {
    const app = fakeApp({});
    expect(applyRunLogsDir(app, true)).toBe(join('/profile', 'logs'));
    expect(app.set).toEqual([join('/profile', 'logs')]);
  });

  it('a run given --user-data-dir does the same, isolated or not', () => {
    const app = fakeApp({ userDataDir: true });
    expect(applyRunLogsDir(app, false)).toBe(join('/profile', 'logs'));
    expect(app.set).toEqual([join('/profile', 'logs')]);
  });

  it("a normal run keeps Electron's logs directory and never moves it", () => {
    const app = fakeApp({});
    expect(applyRunLogsDir(app, false)).toBe('/electron/logs');
    expect(app.set).toEqual([]);
  });

  it('a normal run without an Electron logs path falls back to userData/logs, still without moving it', () => {
    const app = fakeApp({ logs: null });
    expect(applyRunLogsDir(app, false)).toBe(join('/profile', 'logs'));
    expect(app.set).toEqual([]);
  });
});

describe('createIsolatedQuitGate', () => {
  function gate(o: { isolated: boolean; own: number; stop?: () => Promise<void> }) {
    const calls = { stop: 0, quit: 0, prevented: 0 };
    const deps: IsolatedQuitGateDeps = {
      isolated: () => o.isolated,
      ownHostCount: () => o.own,
      stopOwnHosts: () => {
        calls.stop++;
        return o.stop ? o.stop() : Promise.resolve();
      },
      quit: () => {
        calls.quit++;
      },
      boundMs: 1_000,
    };
    const handler = createIsolatedQuitGate(deps);
    const quitOnce = (): void =>
      handler({
        preventDefault: () => {
          calls.prevented++;
        },
      });
    return { calls, quitOnce };
  }

  it('an isolated run with hosts it started holds the quit once, stops them, then quits again', async () => {
    const { calls, quitOnce } = gate({ isolated: true, own: 2 });
    quitOnce();
    expect(calls).toEqual({ stop: 1, quit: 0, prevented: 1 });
    await vi.waitFor(() => expect(calls.quit).toBe(1));
    quitOnce(); // the quit it issued passes straight through
    expect(calls).toEqual({ stop: 1, quit: 1, prevented: 1 });
  });

  it('a normal run never holds the quit or stops a host', () => {
    const { calls, quitOnce } = gate({ isolated: false, own: 2 });
    quitOnce();
    expect(calls).toEqual({ stop: 0, quit: 0, prevented: 0 });
  });

  it('an isolated run with none of its own hosts quits at once', () => {
    const { calls, quitOnce } = gate({ isolated: true, own: 0 });
    quitOnce();
    expect(calls).toEqual({ stop: 0, quit: 0, prevented: 0 });
  });

  it('a stop that never ends is bounded, and a failed stop still quits', async () => {
    vi.useFakeTimers();
    try {
      const hung = gate({ isolated: true, own: 1, stop: () => new Promise<void>(() => undefined) });
      hung.quitOnce();
      await vi.advanceTimersByTimeAsync(999);
      expect(hung.calls.quit).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(hung.calls.quit).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    const failed = gate({ isolated: true, own: 1, stop: () => Promise.reject(new Error('stop failed')) });
    failed.quitOnce();
    await vi.waitFor(() => expect(failed.calls.quit).toBe(1));
  });
});

describe('main entry wiring (static)', () => {
  const source = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('reads isolation once through readIsolatedRun and hands it to the logs path and the quit gate', () => {
    expect(source).toMatch(/const isolatedRun = readIsolatedRun\(\{ env: process\.env/);
    expect(source).toMatch(/applyRunLogsDir\(app, isolatedRun\)/);
    expect(source).toMatch(/isolated: \(\) => isolatedRun,/);
    expect(source).toMatch(/isolatedQuitGate\(e\)/);
  });

  it('stops no terminal server on quit', () => {
    expect(source).not.toMatch(/kill-server/);
    expect(source).not.toMatch(/spawnSync/);
  });
});

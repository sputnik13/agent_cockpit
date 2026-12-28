// @vitest-environment node
/**
 * What the delete dialog says about terminal tabs main could not read: the windows a stopped cockpit-mux daemon
 * recorded. The caveat is dropped only on a positive answer, and deciding it starts no process.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Every child process anything under test tried to start, as `function binary`. */
  spawned: [] as string[],
  mux: null as null | (() => Promise<unknown>),
  home: '',
}));
vi.mock('node:child_process', () => {
  const record = (fn: string) => (bin: unknown) => {
    h.spawned.push(`${fn} ${String(bin)}`);
    throw new Error(`terminalCaveats must not start a process (${fn} ${String(bin)})`);
  };
  return {
    exec: record('exec'),
    execFile: record('execFile'),
    execFileSync: record('execFileSync'),
    execSync: record('execSync'),
    spawn: record('spawn'),
    spawnSync: record('spawnSync'),
  };
});
vi.mock('../providers/local/mux', () => ({
  connectRunningLocalMux: () => h.mux!(),
  localMuxHome: () => h.home,
}));

import { terminalCaveats } from './terminalHolds';

let lastChannel: { stdin: { on: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> } } | null = null;
const running = async () => {
  lastChannel = { stdin: { on: vi.fn(), destroy: vi.fn() } };
  return lastChannel;
};

beforeEach(() => {
  h.home = mkdtempSync(join(tmpdir(), 'term-holds-'));
  h.spawned = [];
  h.mux = running;
});
afterEach(() => rmSync(h.home, { recursive: true, force: true }));

describe('terminal caveats of the delete dialog', () => {
  it('none while the daemon runs: the stopped-daemon caveat is the only one main decides', async () => {
    await expect(terminalCaveats()).resolves.toEqual({ muxStopped: false });
  });

  it('asks only the mux daemon: no process is started to look for terminal sessions elsewhere', async () => {
    await terminalCaveats();
    h.mux = async () => null;
    writeFileSync(join(h.home, 'state.db'), '');
    await terminalCaveats();
    h.mux = async () => {
      throw new Error('connect EACCES');
    };
    await terminalCaveats();
    expect(h.spawned).toEqual([]);
  });

  it('the stopped-mux caveat only when no daemon runs and its home keeps a store', async () => {
    h.mux = async () => null;
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: false });
    writeFileSync(join(h.home, 'state.db'), '');
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: true });
    h.mux = running;
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: false });
    // The probe connection is closed, with a late error handled.
    expect(lastChannel!.stdin.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(lastChannel!.stdin.destroy).toHaveBeenCalled();
    // A daemon that cannot be reached is not "running": the caveat stays.
    h.mux = async () => {
      throw Object.assign(new Error('connect EACCES'), { code: 'EACCES' });
    };
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: true });
  });
});

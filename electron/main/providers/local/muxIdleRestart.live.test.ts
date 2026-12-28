// @vitest-environment node
/**
 * OPT-IN, with real cockpit-mux binaries: an idle daemon of another build is replaced inside the terminal create that
 * finds it. Runs only when `COCKPIT_MUX_IDLE_LIVE_OLD` and `COCKPIT_MUX_IDLE_LIVE_NEW` name two builds of the daemon
 * for this machine whose `version` outputs differ (two files of `cockpit-mux/dist`, for example); skipped otherwise.
 *
 * Everything runs on a throwaway mux home, never the profile's. The test starts the old daemon itself, on an owner
 * pipe, and the launcher starts the new one as an ephemeral run, so both end with the test: the old one by its own
 * `mux.shutdown`, the new one when its owner pipe closes. Nothing is signalled.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/nonexistent-profile' } }));
vi.mock('../../config', () => ({
  loadSettings: () => ({ terminalBackend: 'cockpit-mux', muxPersistScrollback: true, muxScrollbackLines: 10_000 }),
}));

import { withoutCallbackEnv } from '../../callback/envScrub';
import { LocalProvider } from './index';
import { connectRunningLocalMux, localMuxSocketPath, stopLocalMuxOwners } from './mux';

const OLD = process.env['COCKPIT_MUX_IDLE_LIVE_OLD'];
const NEW = process.env['COCKPIT_MUX_IDLE_LIVE_NEW'];
const describeLive = OLD && NEW ? describe : describe.skip;
const NAMES = ['COCKPIT_MUX_HOME', 'COCKPIT_MUX_BIN', 'COCKPIT_MUX_EPHEMERAL'];

async function eventually(assertion: () => void | Promise<void>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

let root: string | undefined;
let oldDaemon: ChildProcess | undefined;
let provider: LocalProvider | undefined;
const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));

afterEach(async () => {
  await provider?.disconnect().catch(() => undefined);
  await stopLocalMuxOwners();
  // Closing the owner pipe is how an owned daemon is told to stop, should the old one still run. Its exit is awaited
  // BEFORE its home goes: a daemon stops by connecting to its own socket path, so one whose socket file was removed
  // under it never ends.
  if (oldDaemon && oldDaemon.exitCode === null && oldDaemon.signalCode === null) {
    const gone = new Promise<void>((resolve) => oldDaemon!.once('exit', () => resolve()));
    (oldDaemon.stdio[3] as Writable | undefined)?.end();
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

describeLive('an idle real daemon of another build', () => {
  it('stops itself and the new build serves the terminal that was asked for', async () => {
    const version = (binary: string) => execFileSync(binary, ['version'], { encoding: 'utf8' }).trim();
    expect(version(OLD!)).not.toBe(version(NEW!));
    // Short: the socket path must stay under the daemon's ordinary-path limit.
    root = mkdtempSync(join(tmpdir(), 'mxl-'));
    const home = join(root, 'm');
    const log = openSync(join(root, 'old.log'), 'a', 0o600);
    oldDaemon = spawn(OLD!, ['--home', home, '--owner-fd=3'], { stdio: ['ignore', log, log, 'pipe'], env: withoutCallbackEnv() });
    closeSync(log);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      oldDaemon!.once('exit', (code, signal) => resolve({ code, signal })),
    );
    await eventually(async () => {
      const channel = await connectRunningLocalMux(home);
      if (!channel) throw new Error(`the old daemon is not listening: ${readFileSync(join(root!, 'old.log'), 'utf8')}`);
      (channel.stdin as Writable).destroy();
    });
    expect(readFileSync(join(home, 'daemon-source-hash'), 'utf8').trim()).toBe(version(OLD!));

    process.env['COCKPIT_MUX_HOME'] = home;
    process.env['COCKPIT_MUX_BIN'] = NEW!;
    process.env['COCKPIT_MUX_EPHEMERAL'] = '1';
    provider = new LocalProvider('idle-live-project', root);
    const received: Uint8Array[] = [];
    // The create that used to fail with "mux handoff requires at least one live pane".
    const terminal = await provider.openTerminal({ cols: 80, rows: 24, key: 'idle-live' });
    provider.onTerminalData(terminal.id, (data) => received.push(Buffer.from(data)));

    // The old daemon ended by itself, on its own shutdown: no signal.
    await expect(exited).resolves.toEqual({ code: 0, signal: null });
    expect(readFileSync(join(home, 'daemon-source-hash'), 'utf8').trim()).toBe(version(NEW!));
    expect(statSync(localMuxSocketPath(home)).isSocket()).toBe(true);
    await provider.writeTerminal(terminal.id, "printf 'idle-%s\\n' restart-ok\n");
    await eventually(() => {
      if (!Buffer.concat(received).includes(Buffer.from('idle-restart-ok'))) throw new Error('the terminal of the new daemon printed nothing');
    });
  }, 30_000);
});

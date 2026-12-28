/**
 * The cockpit-mux daemon is resident: a project disconnect or an app quit only closes the channel,
 * and an EXPLICIT shutdown (Settings, "Shut down Cockpit mux") is the one path that takes it down. After a shutdown
 * that stopped the daemon nothing that opens the channel on demand (a topology read, an agent-pane reconcile or its
 * retry timer, a terminal) may start it again until the project's next explicit connect, and a channel the stopping
 * daemon drops is never reattached (reattaching launches the daemon). A shutdown that stopped nothing (nothing ran,
 * or the daemon refused) leaves every project of that daemon working. The launcher is a fake daemon counting launches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DuplexChannel } from '../remote/transportTypes';
import type { FakeMuxDaemon } from '../remote/fakeMuxDaemon';
import type { MuxShutdownOutcome } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: {
    terminalBackend: 'cockpit-mux',
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
  },
  daemon: null as null | FakeMuxDaemon,
  /** When set, replaces the shared shutdown helper's body (the provider's own bookkeeping is what is under test). */
  interceptShutdown: null as null | (() => Promise<MuxShutdownOutcome>),
}));

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./mux', () => ({
  LocalMuxLauncher: class {
    launch(): Promise<DuplexChannel> {
      return hoisted.daemon!.launch();
    }
    connectExisting(): Promise<DuplexChannel | null> {
      return hoisted.daemon!.connectExisting();
    }
  },
  localMuxHome: () => '/fake/mux-home',
  stopLocalMuxOwners: async () => {},
}));
vi.mock('../remote/muxConnection', async (importOriginal) => {
  const real = await importOriginal<typeof import('../remote/muxConnection')>();
  return {
    ...real,
    shutdownMuxLatched: (...args: Parameters<typeof real.shutdownMuxLatched>) =>
      hoisted.interceptShutdown ? hoisted.interceptShutdown() : real.shutdownMuxLatched(...args),
  };
});

import { fakeMuxDaemon } from '../remote/fakeMuxDaemon';
import { shutdownMuxDaemons } from '../remote/muxConnection';
import { LocalProvider } from './index';

const providers: LocalProvider[] = [];
function newProvider(id: string, root: string): LocalProvider {
  const p = new LocalProvider(id, root);
  providers.push(p);
  return p;
}

/** The Settings action over these providers, as the IPC handler runs it. */
const shutdownAll = (...ps: LocalProvider[]) =>
  shutdownMuxDaemons(
    ps.map((p) => ({
      projectId: p.projectId,
      muxDaemonKey: () => p.muxDaemonKey(),
      shutdownMux: () => p.shutdownMux(),
      releaseMuxShutdown: () => p.releaseMuxShutdown(),
      latchMuxShutdown: () => p.latchMuxShutdown(),
    })),
  );

beforeEach(() => {
  hoisted.daemon = fakeMuxDaemon();
  hoisted.interceptShutdown = null;
  hoisted.settings.terminalBackend = 'cockpit-mux';
});
afterEach(async () => {
  hoisted.interceptShutdown = null;
  for (const p of providers.splice(0)) await p.disconnect();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('cockpit-mux daemon residency (local provider)', () => {
  it('a disconnect closes the channel and never asks the daemon to stop', async () => {
    const provider = newProvider('p1', '/repo');
    await provider.listMuxTopology();
    await provider.disconnect();
    const daemon = hoisted.daemon!;
    expect(daemon.methods).not.toContain('mux.shutdown');
    expect(daemon.running).toBe(true);
    expect(daemon.launches).toBe(1);
  });

  it('after an explicit shutdown no on-demand read starts the daemon again until the next connect', async () => {
    const provider = newProvider('p1', '/repo');
    await provider.listMuxTopology();
    const daemon = hoisted.daemon!;
    expect(daemon.launches).toBe(1);

    await expect(shutdownAll(provider)).resolves.toEqual({ failedProjectIds: [], refusedProjectIds: [], stopped: true, unreached: false });
    expect(daemon.methods).toContain('mux.shutdown');
    expect(daemon.running).toBe(false);

    // A topology read (terminal panel, tab source), the agent-pane surface (reconcile, bind, its retry timer):
    // each refuses instead of launching.
    await expect(provider.listMuxTopology()).rejects.toThrow(/shut down/);
    await expect(provider.muxAgentPanes()!.topology()).rejects.toThrow(/shut down/);
    // The Sessions list (its IPC answers an empty list for a project whose read fails).
    await expect(provider.listMuxSessions()).rejects.toThrow(/shut down/);
    expect(daemon.running).toBe(false);
    expect(daemon.launches).toBe(1);

    // The explicit connect lifts it: the daemon starts on demand again.
    await provider.connect();
    await provider.listMuxTopology();
    expect(daemon.running).toBe(true);
    expect(daemon.launches).toBe(2);
  });

  it('with no channel and no daemon running, nothing is started, it reports nothing running, and nothing is latched', async () => {
    const provider = newProvider('p1', '/repo');
    await expect(shutdownAll(provider)).resolves.toEqual({ failedProjectIds: [], refusedProjectIds: [], stopped: false, unreached: false });
    const daemon = hoisted.daemon!;
    expect(daemon.launches).toBe(0);
    expect(daemon.methods).toEqual([]);
    // Not latched: the project starts its daemon on demand as before.
    await expect(provider.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(1);
  });

  it('with no channel, a daemon that is already running is reached by a probe (never a launch) and stopped', async () => {
    const daemon = hoisted.daemon!;
    // Started by something else (another project, or before this provider opened anything).
    (await daemon.launch()).stdin.end();
    const provider = newProvider('p1', '/repo');
    await expect(provider.shutdownMux()).resolves.toBe('stopped');
    expect(daemon.methods).toEqual(['mux.shutdown']);
    expect(daemon.running).toBe(false);
    expect(daemon.launches).toBe(1);
    await expect(provider.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.launches).toBe(1);
  });

  it('a shutdown while the open is still launching waits for it and stops the daemon on that channel', async () => {
    const daemon = hoisted.daemon!;
    const proceed = daemon.gateNextLaunch();
    const provider = newProvider('p1', '/repo');
    const read = provider.listMuxTopology().catch((error: unknown) => error);
    await vi.waitFor(() => expect(daemon.launches).toBe(1));

    const shutdown = provider.shutdownMux();
    proceed();
    await expect(shutdown).resolves.toBe('stopped');
    await read;
    // Sent on the channel the launch attached, not on a probe of the socket.
    expect(daemon.probes).toBe(0);
    expect(daemon.methods).toContain('mux.shutdown');
    expect(daemon.running).toBe(false);
    await expect(provider.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.launches).toBe(1);
  });

  it('another project whose channel the stopping daemon drops does not reattach (which would relaunch it)', async () => {
    vi.useFakeTimers();
    const a = newProvider('a', '/repo-a');
    const b = newProvider('b', '/repo-b');
    await Promise.all([a.listMuxTopology(), b.listMuxTopology()]);
    const daemon = hoisted.daemon!;
    expect(daemon.launches).toBe(1);
    const states: string[] = [];
    b.onStatusChange((s) => states.push(s.state));

    // The Settings action shuts every open project down at the same time (one shared daemon).
    await expect(shutdownAll(a, b)).resolves.toEqual({ failedProjectIds: [], refusedProjectIds: [], stopped: true, unreached: false });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(daemon.running).toBe(false);
    expect(daemon.launches).toBe(1);
    // Not an outage: the project never went reconnecting/failed over it.
    expect(states.filter((s) => s !== 'connected')).toEqual([]);
    await expect(b.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.launches).toBe(1);
  });

  it('a daemon that refuses to stop keeps serving the project, unlatched, and a later channel drop reattaches', async () => {
    const provider = newProvider('p1', '/repo');
    await provider.listMuxTopology();
    const daemon = hoisted.daemon!;
    daemon.refuseShutdown = 'mux shutdown refused while live sessions exist';

    await expect(provider.shutdownMux()).rejects.toThrow(/refused/);
    await expect(provider.listMuxTopology()).resolves.toMatchObject({ sessions: [] });

    // The channel drops while the daemon keeps running: the project gets a new channel, it is not stuck "shut down".
    daemon.dropChannels();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(provider.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.running).toBe(true);
    expect(daemon.launches).toBe(1);
  });

  it('a refusal releases every project of that daemon, including one whose own shutdown reached nothing', async () => {
    const a = newProvider('a', '/repo-a');
    const b = newProvider('b', '/repo-b');
    await a.listMuxTopology();
    const daemon = hoisted.daemon!;
    daemon.refuseShutdown = 'mux shutdown refused while live sessions exist';

    const result = await shutdownAll(a, b);
    expect(result.stopped).toBe(false);
    expect(result.refusedProjectIds).toContain('a');
    expect(result.failedProjectIds).toEqual([]);
    await expect(a.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    await expect(b.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(1);
  });

  it('a project whose own shutdown failed is latched when another project stopped the same daemon', async () => {
    const a = newProvider('a', '/repo-a');
    const b = newProvider('b', '/repo-b');
    await Promise.all([a.listMuxTopology(), b.listMuxTopology()]);
    const daemon = hoisted.daemon!;
    const result = await shutdownMuxDaemons([
      {
        projectId: 'a',
        muxDaemonKey: () => a.muxDaemonKey(),
        shutdownMux: () => a.shutdownMux(),
        releaseMuxShutdown: () => a.releaseMuxShutdown(),
        latchMuxShutdown: () => a.latchMuxShutdown(),
      },
      {
        // b's own request failed and released it (a refusal raced the stop).
        projectId: 'b',
        muxDaemonKey: () => b.muxDaemonKey(),
        shutdownMux: async () => {
          b.releaseMuxShutdown();
          throw new Error('mux shutdown refused while live sessions exist');
        },
        releaseMuxShutdown: () => b.releaseMuxShutdown(),
        latchMuxShutdown: () => b.latchMuxShutdown(),
      },
    ]);
    expect(result).toEqual({ failedProjectIds: [], refusedProjectIds: ['b'], stopped: true, unreached: false });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await expect(b.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.running).toBe(false);
    expect(daemon.launches).toBe(1);
  });

  it('a disconnect and reconnect during the shutdown keep the instances the project uses now', async () => {
    const provider = newProvider('p1', '/repo');
    await provider.listMuxTopology();
    const daemon = hoisted.daemon!;
    hoisted.interceptShutdown = async () => {
      // While the shutdown is in flight the project is disconnected, reconnected, and opens a new channel.
      await provider.disconnect();
      await provider.connect();
      await provider.listMuxTopology();
      return 'stopped';
    };
    await expect(provider.shutdownMux()).resolves.toBe('stopped');
    hoisted.interceptShutdown = null;
    expect(daemon.openChannels()).toBe(1);

    // The new channel is still the project's: a read reuses it, and a disconnect closes it (nothing orphaned).
    await provider.listMuxTopology();
    expect(daemon.openChannels()).toBe(1);
    await provider.disconnect();
    expect(daemon.openChannels()).toBe(0);
  });
});

/**
 * RemoteProvider's explicit mux shutdown latch (the remote half of the daemon residency contract; the shared helper
 * and the per-daemon settlement are covered in muxConnection.test.ts, the local provider in local/muxResident.test.ts).
 * The provider connects to a fake host (fake connections and helper); the host's mux launcher is a fake daemon
 * counting launches. No SSH.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeMuxDaemon } from './fakeMuxDaemon';
import type { RemoteConnectionSpec } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: {
    deterministicSessionNames: false,
    terminalBackend: 'cockpit-mux',
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
    devEnv: { mode: 'tmux', memoryMaxMb: 16384 },
  },
  daemon: null as null | FakeMuxDaemon,
  sshConfig: {} as { hostName?: string; port?: number; user?: string },
  pool: null as unknown,
}));
vi.mock('./sshConfigResolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sshConfigResolve')>()),
  resolveSshConfig: () => hoisted.sshConfig,
}));

vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
// The real shared pool over fake physical connections: a project connects (one fake helper per host).
vi.mock('./transportFactory', async () => {
  const { SharedHostTransport } = await import('./sharedTransport');
  return { createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never) };
});

import { fakeMuxDaemon } from './fakeMuxDaemon';
import { fakeHelperLauncher, noopEnvLauncher } from './fakeHostHelper';
import { fakeWireFactory } from './fakeHostWire';
import { HostConnectionManager } from './hostConnection';
import { HostLinkPool } from './hostLink';
import { RemoteProvider } from './index';

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'example.invalid',
  user: 'deploy',
  port: 22,
  remotePath: '/srv/repo',
};

let hosts: HostConnectionManager;
const providers: RemoteProvider[] = [];
/** A connected project on the host, whose mux bridge (the host's) reaches the fake daemon. */
async function newProvider(id: string): Promise<RemoteProvider> {
  const p = new RemoteProvider(id, SPEC, { hosts });
  providers.push(p);
  await p.connect();
  return p;
}

beforeEach(() => {
  hoisted.daemon = fakeMuxDaemon();
  hoisted.sshConfig = {};
  hoisted.pool = new HostLinkPool({ createConnection: fakeWireFactory().createConnection });
  hosts = new HostConnectionManager({
    createLauncher: fakeHelperLauncher().createLauncher,
    createEnvLauncher: () => noopEnvLauncher(),
    createMuxLauncher: () => ({ launch: async () => ({ channel: await hoisted.daemon!.launch() }) }),
  });
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const p of providers.splice(0)) await p.disconnect().catch(() => undefined);
  vi.restoreAllMocks();
});

describe('cockpit-mux daemon residency (remote provider)', () => {
  it('after a shutdown that stopped the daemon, no on-demand read starts it again until released', async () => {
    const provider = await newProvider('r1');
    await provider.listMuxTopology();
    const daemon = hoisted.daemon!;
    expect(daemon.launches).toBe(1);

    await expect(provider.shutdownMux()).resolves.toBe('stopped');
    expect(daemon.methods).toContain('mux.shutdown');
    expect(daemon.running).toBe(false);
    await expect(provider.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.launches).toBe(1);

    provider.releaseMuxShutdown();
    await expect(provider.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(2);
  });

  it('with no channel it reaches nothing (no launch, no probe) and reports not-open', async () => {
    const provider = await newProvider('r1');
    await expect(provider.shutdownMux()).resolves.toBe('not-open');
    const daemon = hoisted.daemon!;
    expect(daemon.launches).toBe(0);
    expect(daemon.methods).toEqual([]);
  });

  it('a shutdown while the open is still launching stops the daemon on that channel', async () => {
    const daemon = hoisted.daemon!;
    const proceed = daemon.gateNextLaunch();
    const provider = await newProvider('r1');
    const read = provider.listMuxTopology().catch((error: unknown) => error);
    await vi.waitFor(() => expect(daemon.launches).toBe(1));
    const shutdown = provider.shutdownMux();
    proceed();
    await expect(shutdown).resolves.toBe('stopped');
    await read;
    expect(daemon.methods).toContain('mux.shutdown');
    expect(daemon.running).toBe(false);
    expect(daemon.launches).toBe(1);
  });

  it('a refusal keeps the project working, unlatched', async () => {
    const provider = await newProvider('r1');
    await provider.listMuxTopology();
    const daemon = hoisted.daemon!;
    daemon.refuseShutdown = 'mux shutdown refused while live sessions exist';
    await expect(provider.shutdownMux()).rejects.toThrow(/refused/);
    daemon.dropChannels();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(provider.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(1);
  });

  it('names its daemon by SSH account and host', async () => {
    expect((await newProvider('r1')).muxDaemonKey()).toBe('remote:deploy@example.invalid:22');
  });

  it('names its daemon by the host an ~/.ssh/config alias resolves to, as the transport connects', async () => {
    hoisted.sshConfig = { hostName: 'build-1.internal', port: 2222 };
    expect((await newProvider('r1')).muxDaemonKey()).toBe('remote:deploy@build-1.internal:2222');
  });
});

/**
 * A lost SSH connection over the REAL wire: a real ssh2 server in this process
 * (`ssh2TestServer.ts`), the real `Ssh2Transport`, the real pool (`HostLinkPool`,
 * `SharedHostTransport`), the real `HostConnection` with its mux bridge and helper RPC
 * client on real channels, and real `RemoteProvider`s. Only the far ends are stand-ins
 * (a helper and a mux daemon served inside the test server). No sshd, no remote host,
 * nothing of the machine's `~/.ssh` or of any profile.
 *
 * The defect this pins: once its connection is gone, ssh2 leaves a channel's outgoing
 * side `open`, so every `end()`, `write()`, `close()` and `destroy()` on it runs into
 * the torn-down protocol and THROWS, synchronously (`Invalid Zlib instance` with zlib
 * negotiated). One such throw inside the loss path ended the path: the host's machine
 * never left `connected`, the other consumers of the connection were never told, and
 * the exception surfaced as an `uncaughtException`.
 *
 * Each case runs with zlib negotiated and without, for the three ways a server end
 * closes: SSH disconnect, the socket ending with no SSH message (a killed server
 * process), and a reset.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionStatus } from '../types';
import { writeStreamToDest } from '../exportWrite';

const hoisted = vi.hoisted(() => ({
  settings: { muxPersistScrollback: true, muxScrollbackLines: 10_000, devEnv: { mode: 'none' } },
  pool: null as unknown,
}));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./transportFactory', async () => {
  const { SharedHostTransport } = await import('./sharedTransport');
  return { createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never) };
});

import type { ConnectionMachine } from '../connectionMachine';
import { noopEnvLauncher } from './fakeHostHelper';
import { fakeMuxDaemon, type FakeMuxDaemon } from './fakeMuxDaemon';
import type { LaunchedHelper } from './helper';
import { HostConnectionManager, type HostConnection, type HostHelperLauncher } from './hostConnection';
import { HostLinkPool } from './hostLink';
import { RemoteProvider } from './index';
import { HostKeyTrust } from './knownHosts';
import { FrameDecoder, HelperRpcClient, PROTOCOL_VERSION, encodeFrame } from './rpcClient';
import { startTestSshServer, type DropKind, type TestSshServer } from './ssh2TestServer';
import { Ssh2Transport } from './transport';
import type { DuplexChannel, RemoteTransport } from './transportTypes';

const HELPER_COMMAND = 'exec "$HOME/.agent-cockpit/helper-test"';
const MUX_COMMAND = 'cockpit-mux attach';

/** The real transport, with the test server's known_hosts and a pin file of its own. */
class WireTransport extends Ssh2Transport {
  constructor(
    private readonly trust: HostKeyTrust,
    private readonly knownHosts: string,
  ) {
    super();
  }
  protected override hostKeyTrust(): HostKeyTrust {
    return this.trust;
  }
  protected override userKnownHostsFiles(): string[] {
    return [this.knownHosts];
  }
}

/** The same, handing out channels as ssh2 makes them: an operation on a dead one throws. */
class UnguardedWireTransport extends WireTransport {
  protected override guardChannel(): void {
    // no guard
  }
}

interface Rig {
  server: TestSshServer;
  pool: HostLinkPool;
  hosts: HostConnectionManager;
  daemon: FakeMuxDaemon;
  /** Methods the helper answered, in order (every helper of the run). */
  helperMethods: string[];
  /** Every host status, in order. */
  hostStatuses: string[];
  /** Whether the helper had answered a handshake at each host `connected` edge. */
  helperReadyAtConnected: boolean[];
}

interface Project {
  provider: RemoteProvider;
  transport: RemoteTransport;
  machine: ConnectionMachine;
  statuses: string[];
}

let tmp = '';
let rig: Rig | null = null;
let projects: Project[] = [];
/** Every server a test started; closed after it. */
let servers: TestSshServer[] = [];
/** The test hands out channels with no guard: what Node itself then raises at teardown is not asserted. */
let unguardedRun = false;
let uncaught: unknown[] = [];
let rejections: unknown[] = [];
let savedUncaught: NodeJS.UncaughtExceptionListener[] = [];
let savedRejection: NodeJS.UnhandledRejectionListener[] = [];
let prevHome: string | undefined;
let prevAuthSock: string | undefined;
/** Every WARN line logged so far in this test. */
let warnings: () => string[] = () => [];

const onUncaught = (err: unknown): void => {
  uncaught.push(err);
};
const onRejection = (reason: unknown): void => {
  rejections.push(reason);
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'conn-loss-wire-'));
  prevHome = process.env.HOME;
  prevAuthSock = process.env.SSH_AUTH_SOCK;
  // No `~/.ssh/config`, no agent: the generated key file is the only credential.
  process.env.HOME = join(tmp, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.SSH_AUTH_SOCK;
  for (const level of ['info', 'error', 'debug'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  warnings = () => warn.mock.calls.map((call) => call.map(String).join(' '));
  // This file's own listeners stand in for the runner's, so an exception that
  // escapes an event handler is a recorded fact a test can assert on.
  uncaught = [];
  rejections = [];
  unguardedRun = false;
  savedUncaught = process.listeners('uncaughtException');
  savedRejection = process.listeners('unhandledRejection');
  process.removeAllListeners('uncaughtException');
  process.removeAllListeners('unhandledRejection');
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
});

afterEach(async () => {
  for (const p of projects) await p.provider.disconnect().catch(() => undefined);
  projects = [];
  rig = null;
  for (const server of servers.splice(0)) await server.close();
  // Let what this test left in flight settle before its listeners go: a late
  // exception belongs to this test, not to the next one.
  await new Promise((resolve) => setTimeout(resolve, 30));
  process.removeListener('uncaughtException', onUncaught);
  process.removeListener('unhandledRejection', onRejection);
  for (const listener of savedUncaught) process.on('uncaughtException', listener);
  for (const listener of savedRejection) process.on('unhandledRejection', listener);
  const escaped = { uncaught: uncaught.map(String), rejections: rejections.map(String) };
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = prevAuthSock;
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
  // The teardown too (disconnects, then the server going away under what is left).
  if (!unguardedRun) expect(escaped).toEqual({ uncaught: [], rejections: [] });
});

/** A host-key trust that asks nobody and pins nothing outside the test's directory. */
function testTrust(): HostKeyTrust {
  return new HostKeyTrust({
    pinnedPath: () => join(tmp, 'profile', 'ssh_known_hosts'),
    confirm: async () => false,
    notify: () => undefined,
  });
}

async function startRig(opts: {
  compress: boolean;
  budget?: number;
  holdSftpReads?: boolean;
  /** Hand out channels with no guard (the layers above must hold on their own). */
  unguarded?: boolean;
}): Promise<Rig> {
  unguardedRun = opts.unguarded === true;
  const daemon = fakeMuxDaemon();
  const helperMethods: string[] = [];
  const server = await startTestSshServer(join(tmp, 'server'), {
    compress: opts.compress,
    ...(opts.holdSftpReads ? { holdSftpReads: true } : {}),
    onExec: (command, channel) => {
      const safely = (fn: () => void): void => {
        try {
          fn();
        } catch {
          // the server's side of a connection that is already gone
        }
      };
      if (command === HELPER_COMMAND) {
        // A helper: answers every request, exits on EOF.
        const decoder = new FrameDecoder();
        channel.on('data', (chunk: Buffer) => {
          for (const msg of decoder.push(chunk)) {
            const req = msg as { id: number; method: string; params: Record<string, unknown> };
            helperMethods.push(req.method);
            const result =
              req.method === 'handshake'
                ? { protocolVersion: PROTOCOL_VERSION, pid: 4242 }
                : req.method === 'callback.bind'
                  ? {
                      callbackSock: `/run/user/1000/agent-cockpit/callback/host-${String(req.params['projectId'])}.sock`,
                      cliPath: '/home/tester/.agent-cockpit/bin/linux-amd64/cockpit',
                    }
                  : {};
            safely(() => channel.write(encodeFrame({ id: req.id, result, error: null })));
          }
        });
        channel.on('end', () =>
          safely(() => {
            channel.exit(0);
            channel.end();
          }),
        );
        return true;
      }
      if (command === MUX_COMMAND) {
        // The bridge to the host's one mux daemon.
        void daemon.launch().then((side) => {
          channel.on('data', (chunk: Buffer) => side.stdin.write(chunk));
          side.stdout.on('data', (chunk: Buffer) => safely(() => channel.write(chunk)));
          side.stdout.on('end', () =>
            safely(() => {
              channel.exit(0);
              channel.end();
            }),
          );
          channel.on('end', () => side.stdin.end());
          channel.on('close', () => side.stdin.end());
        });
        return true;
      }
      return false;
    },
  });
  servers.push(server);
  const trust = testTrust();
  const pool = new HostLinkPool({
    createConnection: () =>
      opts.unguarded
        ? new UnguardedWireTransport(trust, server.knownHostsPath)
        : new WireTransport(trust, server.knownHostsPath),
    lingerMs: 20,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
  });
  hoisted.pool = pool;
  const hostStatuses: string[] = [];
  const helperReadyAtConnected: boolean[] = [];
  let handshakesAnswered = 0;
  const createLauncher = (transport: RemoteTransport, options: { onClient?: (c: HelperRpcClient) => void }): HostHelperLauncher => ({
    // As `RemoteHelperLauncher.launch` after provisioning: the RPC client sits on the
    // real channel, and the channel's close handle ends its writable half.
    launch: async (): Promise<LaunchedHelper> => {
      const stream = await transport.execStream(HELPER_COMMAND);
      const channel = { close: () => stream.stdin.end() };
      const client = new HelperRpcClient(stream);
      options.onClient?.(client);
      const handshake = await client.handshake();
      handshakesAnswered += 1;
      return { client, handshake, channel, remotePath: './.agent-cockpit/helper-test', version: '0.0.0-test' };
    },
  });
  const hosts = new HostConnectionManager({
    createLauncher,
    createEnvLauncher: () => noopEnvLauncher(),
    createMuxLauncher: (transport) => ({
      launch: async (): Promise<{ channel: DuplexChannel }> => ({ channel: await transport.execStream(MUX_COMMAND) }),
    }),
  });
  let connects = 0;
  hosts.onHostStatus((_key, status: ConnectionStatus) => {
    hostStatuses.push(status.state);
    if (status.state === 'connected') {
      connects += 1;
      helperReadyAtConnected.push(handshakesAnswered === connects);
    }
  });
  rig = { server, pool, hosts, daemon, helperMethods, hostStatuses, helperReadyAtConnected };
  return rig;
}

async function project(r: Rig, id: string): Promise<Project> {
  const provider = new RemoteProvider(id, r.server.spec(`/srv/${id}`), {
    hosts: r.hosts,
    handleCallback: () => ({ ok: true }) as never,
  });
  const internals = provider as unknown as { transport: RemoteTransport; machine: ConnectionMachine };
  const p: Project = { provider, transport: internals.transport, machine: internals.machine, statuses: [] };
  provider.onStatusChange((s) => p.statuses.push(s.state));
  projects.push(p);
  await provider.connect();
  expect(p.machine.current().state).toBe('connected');
  return p;
}

function hostOf(r: Rig): HostConnection {
  return r.hosts.hostFor(r.server.spec());
}

/** One request on the project's share of the host's mux bridge. */
async function muxTopology(p: Project): Promise<unknown> {
  const view = p.provider.muxConnection();
  await view.open();
  return view.current().request('session.topology', {});
}

const KINDS: DropKind[] = ['disconnect', 'fin', 'reset'];
const CASES = [true, false].flatMap((compress) => KINDS.map((kind) => ({ compress, kind })));

/** One comparison, so a failure shows the exception beside the states it left behind. */
async function expectAllDisconnected(r: Rig, ...ps: Project[]): Promise<void> {
  await vi.waitFor(() =>
    expect({
      uncaught: uncaught.map(String),
      host: hostOf(r).status().state,
      projects: ps.map((p) => p.machine.current().state),
    }).toEqual({ uncaught: [], host: 'disconnected', projects: ps.map(() => 'disconnected') }),
  );
}

/** Nothing escaped an event handler or a promise, now or a moment later. */
async function expectNothingEscaped(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect({ uncaught: uncaught.map(String), rejections: rejections.map(String) }).toEqual({
    uncaught: [],
    rejections: [],
  });
}

/**
 * Reconnect is a new connect: a new SSH connection, a new helper, `connected` only
 * once it answered. `forB` is how many more connections project B's connect opens
 * (one when the budget left no room on A's).
 */
async function expectReconnectWorks(r: Rig, a: Project, b: Project, connectionsBefore: number, forB = 0): Promise<void> {
  await a.provider.connect();
  expect(r.server.connections).toHaveLength(connectionsBefore + 1);
  expect(hostOf(r).status().state).toBe('connected');
  expect(a.machine.current().state).toBe('connected');
  expect(b.machine.current().state).toBe('disconnected');
  expect(r.hostStatuses.slice(-3)).toEqual(['disconnected', 'connecting', 'connected']);
  expect(r.helperReadyAtConnected).toEqual([true, true]);
  expect(r.server.connections[connectionsBefore]!.commands).toContain(HELPER_COMMAND);
  await expect(muxTopology(a)).resolves.toMatchObject({ sessions: [] });
  await b.provider.connect();
  expect(b.machine.current().state).toBe('connected');
  expect(r.server.connections).toHaveLength(connectionsBefore + 1 + forB);
  await expect(muxTopology(b)).resolves.toMatchObject({ sessions: [] });
}

describe.each(CASES)('the connection is lost ($kind, zlib $compress)', ({ compress, kind }) => {
  it('the host and every project on it report disconnected, nothing is thrown, and a reconnect works', async () => {
    const r = await startRig({ compress, holdSftpReads: true });
    const a = await project(r, 'proj-a');
    const b = await project(r, 'proj-b');
    expect(r.server.connections).toHaveLength(1);
    expect(r.server.connections[0]!.compress).toBe(compress ? 'zlib@openssh.com' : 'none');

    // Every kind of user of the connection: the helper RPC and callback binds (the
    // connects above), the mux bridge with both projects on it, an agent channel on
    // the host's transport, a channel of project B's own, and a byte read in flight.
    await expect(muxTopology(a)).resolves.toMatchObject({ sessions: [] });
    await expect(muxTopology(b)).resolves.toMatchObject({ sessions: [] });
    const agent = await hostOf(r).brokerSpawn()!.open(['agent-attach', 'placeholder']);
    agent.stdout.on('error', () => undefined);
    const own = await b.transport.execStream('own channel of proj-b');
    own.stdout.on('error', () => undefined);
    own.stdout.resume();
    const reading = await a.transport.createReadStream('/srv/proj-a/blob.bin');
    reading.on('error', () => undefined);
    reading.resume();
    expect(r.helperMethods.filter((m) => m === 'callback.bind')).toHaveLength(2);

    r.server.connections[0]!.drop(kind);

    await expectAllDisconnected(r, a, b);
    // Each machine left `connected` by exactly one edge, straight to `disconnected`.
    expect(r.hostStatuses).toEqual(['connecting', 'connected', 'disconnected']);
    expect(a.statuses).toEqual(['connecting', 'connected', 'disconnected']);
    expect(b.statuses).toEqual(['connecting', 'connected', 'disconnected']);
    await vi.waitFor(() => expect(r.pool.linkFor(r.server.spec()).liveConnections()).toBe(0));
    // Whatever an owner still does with its dead channel does not throw either.
    expect(() => own.stdin.write('late')).not.toThrow();
    expect(() => own.stdin.end()).not.toThrow();
    expect(() => own.close?.()).not.toThrow();
    expect(() => agent.kill()).not.toThrow();
    expect(() => reading.destroy()).not.toThrow();
    // A request on the dead bridge is refused, not thrown and not left waiting.
    await expect(muxTopology(a)).rejects.toThrow();
    await expectNothingEscaped();

    await expectReconnectWorks(r, a, b, 1);
    await expectNothingEscaped();
  }, 20_000);
});

describe.each(KINDS)('the loss report does not depend on the channel guard (%s, zlib)', (kind) => {
  it('with channels that throw as ssh2 makes them, the host and every project still report disconnected', async () => {
    const r = await startRig({ compress: true, unguarded: true });
    const a = await project(r, 'proj-a');
    const b = await project(r, 'proj-b');
    await expect(muxTopology(a)).resolves.toMatchObject({ sessions: [] });
    await expect(muxTopology(b)).resolves.toMatchObject({ sessions: [] });
    const own = await b.transport.execStream('own channel of proj-b');
    own.stdout.on('error', () => undefined);
    own.stdout.resume();

    r.server.connections[0]!.drop(kind);

    await expectAllDisconnected(r, a, b);
    expect(r.hostStatuses).toEqual(['connecting', 'connected', 'disconnected']);
    expect(a.statuses).toEqual(['connecting', 'connected', 'disconnected']);
    expect(b.statuses).toEqual(['connecting', 'connected', 'disconnected']);
    // The premise: closing these channels did throw (the host says so as it goes on).
    expect(warnings().join('\n')).toMatch(/closing the helper channel of .* failed: Invalid Zlib instance/);
    await expectNothingEscaped();

    await expectReconnectWorks(r, a, b, 1);
    await expectNothingEscaped();
  }, 20_000);
});

describe('a project with a channel on another connection of the pool', () => {
  it.each([false, true])(
    'loses its project folder connection: its channel on the connection that is still up is closed (guard off: %s)',
    async (unguarded) => {
      // Budget 2: the helper and the mux bridge fill connection 1, so project B's own
      // channel opens on connection 2 while connection 1 stays the one it connected on.
      const r = await startRig({ compress: true, budget: 2, unguarded });
      const a = await project(r, 'proj-a');
      const b = await project(r, 'proj-b');
      await expect(muxTopology(a)).resolves.toMatchObject({ sessions: [] });
      const own = await b.transport.execStream('own channel of proj-b');
      own.stdout.on('error', () => undefined);
      own.stdout.resume();
      expect(r.server.connections).toHaveLength(2);
      expect(r.server.connections[0]!.commands).toEqual([HELPER_COMMAND, MUX_COMMAND]);
      expect(r.server.connections[1]!.commands).toEqual(['own channel of proj-b']);

      r.server.connections[0]!.drop('fin');

      await expectAllDisconnected(r, a, b);
      // B's channel on the live connection got B's EOF (a helper there would exit), and
      // the connection it ran on, now unused, is closed by the pool, not by the loss.
      await vi.waitFor(() => expect(r.server.connections[1]!.eofs).toEqual(['own channel of proj-b']));
      await vi.waitFor(() => expect(r.server.live()).toEqual([]));
      await expectNothingEscaped();

      // The new helper and A's bridge fill the new connection (budget 2), so B connects on one more.
      await expectReconnectWorks(r, a, b, 2, 1);
      await expectNothingEscaped();
    },
    20_000,
  );
});

describe.each(CASES)('a channel of the real transport after its connection died ($kind, zlib $compress)', ({ compress, kind }) => {
  /** One connected transport and the server's side of its connection. */
  async function connected(
    opts: { holdSftpReads?: boolean } = {},
  ): Promise<{ t: WireTransport; server: TestSshServer }> {
    const server = await startTestSshServer(join(tmp, 'server'), {
      compress,
      ...opts,
      holdSftpMkdir: true,
      holdSftpWrites: true,
      // A command that reads its input and never ends by itself, whatever arrives.
      onExec: (command, channel) => {
        if (command !== 'ignore eof') return false;
        channel.resume();
        return true;
      },
    });
    servers.push(server);
    const t = new WireTransport(testTrust(), server.knownHostsPath);
    await t.connect(server.spec(), { target: server.target(), readyTimeoutMs: 10_000 });
    return { t, server };
  }
  const down = (t: WireTransport): Promise<void> => vi.waitFor(() => expect(t.state()).toBe('disconnected'));

  it('write, end, close and destroy do not throw, and nothing is raised later', async () => {
    const { t, server } = await connected();
    const stream = await t.execStream('long-lived');
    stream.stdout.on('error', () => undefined);
    stream.stdout.resume();
    const other = await t.execStream('long-lived 2');
    other.stdout.on('error', () => undefined);
    other.stdout.resume();

    server.connections[0]!.drop(kind);
    await down(t);

    expect(() => stream.stdin.write('late')).not.toThrow();
    expect(() => stream.stdin.end()).not.toThrow();
    expect(() => stream.close?.()).not.toThrow();
    expect(() => other.stdin.destroy()).not.toThrow();
    // The dropped write completed: the stream is not left mid-write, so its end finishes.
    await vi.waitFor(() => expect(stream.stdin.writableFinished).toBe(true));
    await expectNothingEscaped();
  });

  it('a channel ended while the connection was up, and not yet closed by the server, raises nothing when the connection dies', async () => {
    const { t, server } = await connected();
    const stream = await t.execStream('ignore eof');
    stream.stdout.on('error', () => undefined);
    stream.stdout.resume();
    stream.stdin.end();
    await vi.waitFor(() => expect(server.connections[0]!.eofs).toEqual(['ignore eof']));

    // The reader's side ends with the connection; Node then destroys the stream by
    // itself, which closes the channel through the dead protocol.
    server.connections[0]!.drop(kind);
    await down(t);
    await expectNothingEscaped();
  });

  it('a provisioning mkdir in flight rejects, raises nothing, and every other channel still closes', async () => {
    const { t, server } = await connected();
    const stream = await t.execStream('long-lived');
    let closed = false;
    stream.stdout.on('error', () => undefined);
    stream.stdout.on('close', () => {
      closed = true;
    });
    stream.stdout.resume();
    const session = await t.beginProvision();
    const making = session.mkdirp('/srv/placeholder/.agent-cockpit');
    const refused = expect(making).rejects.toThrow(/failed to create/);
    await vi.waitFor(() => expect(server.connections[0]!.mkdirs).toEqual(['/srv/placeholder/.agent-cockpit']));

    // ssh2 fails the pending request as it cleans the dead connection up; what the
    // session does next with that SFTP channel runs inside that cleanup.
    server.connections[0]!.drop(kind);

    await refused;
    await down(t);
    await vi.waitFor(() => expect(closed).toBe(true));
    expect(() => session.end()).not.toThrow();
    await expectNothingEscaped();
  });

  it('a helper upload in flight rejects (it does not hang), raises nothing, and every other channel still closes', async () => {
    const { t, server } = await connected();
    const stream = await t.execStream('long-lived');
    let closed = false;
    stream.stdout.on('error', () => undefined);
    stream.stdout.on('close', () => {
      closed = true;
    });
    stream.stdout.resume();
    const local = join(tmp, 'helper.bin');
    writeFileSync(local, Buffer.alloc(64 * 1024, 7));
    const session = await t.beginProvision();
    const uploading = session.replaceExecutable(local, '/srv/placeholder/.agent-cockpit/helper', 0o755);
    const refused = expect(uploading).rejects.toThrow(/upload failed/);
    await vi.waitFor(() => expect(server.connections[0]!.writes).toBeGreaterThan(0));

    // ssh2's own transfer closes its remote handle when a write fails, and the
    // session then removes the temporary file: both on the dead SFTP channel.
    server.connections[0]!.drop(kind);

    await refused;
    await down(t);
    await vi.waitFor(() => expect(closed).toBe(true));
    await expectNothingEscaped();
  });

  it('a provisioning request made after the connection died is refused at once, never left unanswered', async () => {
    const { t, server } = await connected();
    const session = await t.beginProvision();
    const local = join(tmp, 'helper.bin');
    writeFileSync(local, Buffer.alloc(1024, 7));

    server.connections[0]!.drop(kind);
    await down(t);

    await expect(session.exists('/srv/placeholder/.agent-cockpit/helper')).resolves.toBe(false);
    await expect(session.mkdirp('/srv/placeholder/.agent-cockpit')).rejects.toThrow('SSH client is not connected');
    await expect(session.uploadExecutable(local, '/srv/placeholder/helper', 0o755)).rejects.toThrow(
      'SSH client is not connected',
    );
    await expect(session.replaceExecutable(local, '/srv/placeholder/helper', 0o755)).rejects.toThrow(
      'SSH client is not connected',
    );
    expect(() => session.end()).not.toThrow();
    await expectNothingEscaped();
  });

  it('a download with a read in flight fails (it does not hang), leaves no file, and raises nothing', async () => {
    const { t, server } = await connected({ holdSftpReads: true });
    const dest = join(tmp, 'download.bin');
    const source = await t.createReadStream('/srv/placeholder/blob.bin');
    const writing = writeStreamToDest(source, dest);
    const refused = expect(writing).rejects.toThrow();
    await vi.waitFor(() => expect(server.connections[0]!.reads).toBeGreaterThan(0));

    server.connections[0]!.drop(kind);

    await refused;
    await down(t);
    expect(readdirSync(tmp).filter((name) => name.startsWith('download.bin'))).toEqual([]);
    await expectNothingEscaped();
  });

  it('an open byte stream with no read in flight fails with the connection, and a later read does not hang', async () => {
    const { t, server } = await connected();
    const source = await t.createReadStream('/srv/placeholder/blob.bin');
    const errors: string[] = [];
    source.on('error', (err: Error) => errors.push(err.message));
    // ssh2 reads ahead until the stream's buffer is full, then asks for nothing more.
    await vi.waitFor(() => expect(source.readableLength).toBeGreaterThanOrEqual(source.readableHighWaterMark));
    const asked = server.connections[0]!.reads;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.connections[0]!.reads).toBe(asked);

    server.connections[0]!.drop(kind);
    await down(t);

    // Its owner hears of the loss from the stream itself.
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    expect(source.destroyed).toBe(true);
    const reading = (async (): Promise<number> => {
      let bytes = 0;
      for await (const chunk of source) bytes += (chunk as Buffer).byteLength;
      return bytes;
    })();
    await expect(reading).rejects.toThrow();
    await expectNothingEscaped();
  });

  it('a command in flight resolves with no exit code', async () => {
    const { t, server } = await connected();
    const running = t.exec('ignore eof');
    await vi.waitFor(() => expect(server.connections[0]!.commands).toEqual(['ignore eof']));

    server.connections[0]!.drop(kind);

    await expect(running).resolves.toMatchObject({ code: null });
    await down(t);
    await expectNothingEscaped();
  });
});

describe('an SFTP session on a connection that stays up', () => {
  it('leaves no listener on the connection once it has ended (a provisioning session, a byte stream)', async () => {
    /** The transport, counting what listens for its connection's close. */
    class CountingTransport extends WireTransport {
      closeListeners: () => number = () => 0;
      protected override createClient(): ReturnType<WireTransport['createClient']> {
        const client = super.createClient();
        this.closeListeners = () => client.listenerCount('close');
        return client;
      }
    }
    const server = await startTestSshServer(join(tmp, 'server'), { compress: true });
    servers.push(server);
    const t = new CountingTransport(testTrust(), server.knownHostsPath);
    await t.connect(server.spec(), { target: server.target(), readyTimeoutMs: 10_000 });
    const before = t.closeListeners();

    for (let i = 0; i < 3; i += 1) {
      const session = await t.beginProvision();
      expect(t.closeListeners()).toBe(before + 1);
      await session.exists('/srv/placeholder/anything');
      session.end();
      await vi.waitFor(() => expect(t.closeListeners()).toBe(before));

      const source = await t.createReadStream('/srv/placeholder/blob.bin');
      expect(t.closeListeners()).toBe(before + 1);
      source.destroy();
      await vi.waitFor(() => expect(t.closeListeners()).toBe(before));
    }

    await t.disconnect();
    await expectNothingEscaped();
  });
});

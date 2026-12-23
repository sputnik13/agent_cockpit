import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decode, encode } from '@msgpack/msgpack';
import { subscribe, type LogEntry } from '../../logger';
import {
  MUX_FOREIGN_HOST_MARKER,
  MUX_STALE_SOCKET_MARKER,
  RemoteMuxLauncher,
  ensureDaemonCommand,
} from './mux';
import type { ProvisionSession, RemoteTransport } from './transportTypes';

vi.mock('electron', () => ({ app: { isPackaged: false } }));

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function artifactDir(
  filename = 'cockpit-mux-0.1.0-linux-amd64',
  sourceHash?: string,
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cockpit-mux-artifacts-'));
  roots.push(root);
  const artifact = 'mux binary';
  await writeFile(join(root, filename), artifact);
  await writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({
      version: '0.1.0',
      ...(sourceHash ? { sourceHash } : {}),
      binaries: [{ os: 'linux', arch: 'amd64', filename, sha256: sha256(artifact) }],
    }),
  );
  return root;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function transport(session: ProvisionSession) {
  const channel = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  };
  return {
    exec: vi.fn(async (command: string) =>
      command === 'uname -sm'
        ? { stdout: 'Linux x86_64\n', stderr: '', code: 0 }
        : { stdout: '', stderr: '', code: 0 },
    ),
    beginProvision: vi.fn(async () => session),
    execStream: vi.fn(async () => channel),
    channel,
  };
}

function replyToMethod(
  channel: ReturnType<typeof transport>['channel'],
  method: string,
  reply: { data?: unknown; error?: string } = {},
): void {
  let buffered = Buffer.alloc(0);
  channel.stdin.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.byteLength >= 4) {
      const size = buffered.readUInt32BE(0);
      if (buffered.byteLength < size + 4) return;
      const frame = decode(buffered.subarray(4, size + 4)) as { id?: number; method?: string };
      buffered = buffered.subarray(size + 4);
      if (frame.method !== method || frame.id == null) continue;
      const response = encode(
        reply.error ? { id: frame.id, error: reply.error } : { id: frame.id, data: encode(reply.data ?? {}) },
      );
      const output = Buffer.alloc(4 + response.byteLength);
      output.writeUInt32BE(response.byteLength, 0);
      Buffer.from(response).copy(output, 4);
      channel.stdout.write(output);
    }
  });
}

function replyToUpgrade(channel: ReturnType<typeof transport>['channel'], accepted: boolean): void {
  replyToMethod(
    channel,
    'mux.upgrade',
    accepted ? {} : { error: 'incompatible mux handoff engine' },
  );
}

describe('RemoteMuxLauncher', () => {
  it('prefers the newest additive versioned manifest over the legacy manifest', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    const artifacts = await artifactDir();
    const newer = 'cockpit-mux-0.1.1-linux-amd64';
    await writeFile(join(artifacts, newer), 'new mux binary');
    await writeFile(
      join(artifacts, 'manifest-0.1.1.json'),
      JSON.stringify({
        version: '0.1.1',
        sourceHash: 'new-hash',
        binaries: [
          { os: 'linux', arch: 'amd64', filename: newer, sha256: sha256('new mux binary') },
        ],
      }),
    );

    const result = await new RemoteMuxLauncher(
      fake as unknown as RemoteTransport,
      artifacts,
    ).launch();

    expect(result.remotePath).toBe('./.agent-cockpit/cockpit-mux-0.1.1-linux-amd64');
    expect(session.uploadExecutable).toHaveBeenCalledWith(
      join(artifacts, newer),
      result.remotePath,
      0o755,
    );
  });

  it('provisions the matching binary and launches a raw attach bridge', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    const artifacts = await artifactDir();

    const result = await new RemoteMuxLauncher(
      fake as unknown as RemoteTransport,
      artifacts,
    ).launch("/tmp/mux socket's");

    expect(result.remotePath).toBe('./.agent-cockpit/cockpit-mux-0.1.0-linux-amd64');
    expect(session.mkdirp).toHaveBeenCalledWith('./.agent-cockpit');
    expect(session.uploadExecutable).toHaveBeenCalledWith(
      join(artifacts, 'cockpit-mux-0.1.0-linux-amd64'),
      './.agent-cockpit/cockpit-mux-0.1.0-linux-amd64',
      0o755,
    );
    expect(session.end).toHaveBeenCalledOnce();
    expect(fake.exec).toHaveBeenCalledWith(
      expect.stringContaining(
        'ln -s "$HOME/.agent-cockpit/cockpit-mux-0.1.0-linux-amd64" "$HOME/.agent-cockpit/cockpit-mux"',
      ),
      { timeoutMs: 2_000 },
    );
    expect(fake.exec).toHaveBeenCalledWith(
      expect.stringContaining('if test -L "$HOME/.agent-cockpit/cockpit-mux"; then exit 0; fi'),
      { timeoutMs: 2_000 },
    );
    expect(fake.exec).toHaveBeenCalledWith(
      expect.stringContaining('nohup "$HOME/.agent-cockpit/cockpit-mux-0.1.0-linux-amd64"'),
      { timeoutMs: 2_000 },
    );
    expect(fake.execStream).toHaveBeenCalledWith(
      "exec \"$HOME/.agent-cockpit/cockpit-mux-0.1.0-linux-amd64\" bridge --socket '/tmp/mux socket'\\''s'",
    );
    expect(result.channel).toBe(fake.channel);
  });

  it('starts the daemon through the injected cap wrapper (re-evaluated per launch)', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    const artifacts = await artifactDir();
    await new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts, (c) => `CAPWRAP ${c}`).launch(
      '/tmp/s',
    );
    expect(fake.exec).toHaveBeenCalledWith(
      expect.stringMatching(
        /nohup CAPWRAP "\$HOME\/\.agent-cockpit\/cockpit-mux-0\.1\.0-linux-amd64" --home "\$HOME\/\.agent-cockpit\/mux" > /,
      ),
      { timeoutMs: 2_000 },
    );
  });

  it('rejects a manifest filename that could escape the remote mux directory', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    const artifacts = await artifactDir('../cockpit-mux-0.1.0-linux-amd64');

    await expect(
      new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch('/tmp/mux.sock'),
    ).rejects.toThrow(/invalid mux artifact filename/i);
    expect(fake.beginProvision).not.toHaveBeenCalled();
  });

  it('rejects a locally corrupted artifact before opening an SFTP provisioning session', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    const artifacts = await artifactDir();
    await writeFile(join(artifacts, 'cockpit-mux-0.1.0-linux-amd64'), 'corrupted binary');

    await expect(
      new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch('/tmp/mux.sock'),
    ).rejects.toThrow(/checksum mismatch/i);
    expect(fake.beginProvision).not.toHaveBeenCalled();
  });

  it('does not open a raw bridge when the remote daemon fails to become ready', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => true),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    fake.exec.mockImplementation(async (command: string) =>
      command === 'uname -sm'
        ? { stdout: 'Linux x86_64\n', stderr: '', code: 0 }
        : command.includes('for attempt')
          ? { stdout: '', stderr: 'socket did not appear', code: 1 }
          : { stdout: '', stderr: '', code: 0 },
    );
    const artifacts = await artifactDir();

    await expect(
      new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch('/tmp/mux.sock'),
    ).rejects.toThrow(/did not become ready/i);
    expect(fake.execStream).not.toHaveBeenCalled();
  });

  it('atomically replaces a stale remote binary when the manifest has a source hash', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => true),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    fake.exec.mockImplementation(async (command: string) => {
      if (command === 'uname -sm') return { stdout: 'Linux x86_64\n', stderr: '', code: 0 };
      if (command.endsWith(' version')) return { stdout: 'old-hash\n', stderr: '', code: 0 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const artifacts = await artifactDir('cockpit-mux-0.1.0-linux-amd64', 'new-hash');

    await new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch(
      '/tmp/mux.sock',
    );

    expect(session.uploadExecutable).not.toHaveBeenCalled();
    expect(session.replaceExecutable).toHaveBeenCalledWith(
      join(artifacts, 'cockpit-mux-0.1.0-linux-amd64'),
      './.agent-cockpit/cockpit-mux-0.1.0-linux-amd64',
      0o755,
    );
  });

  it('performs a verified live handoff when a live daemon records a different source hash', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    let upgraded = false;
    replyToUpgrade(fake.channel, true);
    fake.channel.stdin.on('data', (chunk: Buffer) => {
      if (Buffer.from(chunk).includes(Buffer.from('mux.upgrade'))) upgraded = true;
    });
    fake.exec.mockImplementation(async (command: string) => {
      if (command === 'uname -sm') return { stdout: 'Linux x86_64\n', stderr: '', code: 0 };
      if (command.includes('daemon-source-hash'))
        return { stdout: '', stderr: '', code: upgraded ? 0 : 42 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const artifacts = await artifactDir('cockpit-mux-0.1.0-linux-amd64', 'new-hash');

    await new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch();

    expect(upgraded).toBe(true);
    expect(fake.execStream).toHaveBeenCalledWith(
      'exec "$HOME/.agent-cockpit/cockpit-mux-0.1.0-linux-amd64" --home "$HOME/.agent-cockpit/mux" bridge',
    );
  });

  it('restarts an idle stale daemon instead of attempting an impossible live handoff', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    const shutdown = transport(session).channel;
    const bridge = transport(session).channel;
    let idleStopped = false;
    replyToMethod(fake.channel, 'mux.upgrade', { error: 'mux handoff requires at least one live pane' });
    replyToMethod(shutdown, 'mux.shutdown');
    shutdown.stdin.on('data', (chunk: Buffer) => {
      if (Buffer.from(chunk).includes(Buffer.from('mux.shutdown'))) idleStopped = true;
    });
    fake.execStream
      .mockResolvedValueOnce(fake.channel)
      .mockResolvedValueOnce(shutdown)
      .mockResolvedValueOnce(bridge);
    fake.exec.mockImplementation(async (command: string) => {
      if (command === 'uname -sm') return { stdout: 'Linux x86_64\n', stderr: '', code: 0 };
      if (command.includes('daemon-source-hash'))
        return { stdout: '', stderr: '', code: idleStopped ? 0 : 42 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const artifacts = await artifactDir('cockpit-mux-0.1.0-linux-amd64', 'new-hash');

    await new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch();

    expect(idleStopped).toBe(true);
    expect(fake.exec).toHaveBeenCalledWith(
      expect.stringContaining('if test ! -S "$HOME/.agent-cockpit/mux/mux.sock"; then exit 0; fi'),
      { timeoutMs: 2_000 },
    );
  });

  it('surfaces an upgrade failure when live handoff is rejected', async () => {
    const session: ProvisionSession = {
      exists: vi.fn(async () => false),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
    const fake = transport(session);
    replyToUpgrade(fake.channel, false);
    fake.exec.mockImplementation(async (command: string) => {
      if (command === 'uname -sm') return { stdout: 'Linux x86_64\n', stderr: '', code: 0 };
      if (command.includes('daemon-source-hash')) return { stdout: '', stderr: '', code: 42 };
      return { stdout: '', stderr: '', code: 0 };
    });
    const artifacts = await artifactDir('cockpit-mux-0.1.0-linux-amd64', 'new-hash');

    await expect(
      new RemoteMuxLauncher(fake as unknown as RemoteTransport, artifacts).launch(),
    ).rejects.toMatchObject({ phase: 'upgrade' });
  });
});

/**
 * `ensureDaemonCommand` run by a real `/bin/sh` in a private $HOME. `pgrep` is a
 * PATH stub answering from a queue file (the daemon-match definition itself is
 * hostBackend's, covered there); the mux binary is a stub whose `ls` really
 * connects to the socket and reports ECONNREFUSED on stderr in the Go client's
 * words (a connected `ls` prints a decoy line with the same words on stdout), and
 * whose daemon mode records the start and binds the socket.
 */
const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((path) => existsSync(path));

// Real processes: generous per-test time so a loaded full-suite run cannot time them out.
describe.skipIf(process.platform === 'win32').each(SHELLS)(
  'ensureDaemonCommand (real shell: %s)',
  { timeout: 20_000 },
  (shell) => {
    const REMOTE_PATH = './.agent-cockpit/cockpit-mux-0.1.0-linux-amd64';
    const servers: Server[] = [];
    afterEach(async () => {
      await Promise.all(
        servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))),
      );
    });

    interface Host {
      home: string;
      socket: string;
      /** Exit statuses pgrep returns in order (`slow`: hangs 5 s); the last repeats. */
      pgrep(statuses: (number | 'slow')[]): Promise<void>;
      /** The machine name recorded in the mux home, or null. */
      hostName(): Promise<string | null>;
      recordHostName(name: string): Promise<void>;
      starts(): Promise<string[]>;
      run(sourceHash?: string): Promise<{ code: number | null; stdout: string; stderr: string }>;
    }

    async function host(): Promise<Host> {
      // A short root: a Unix socket path is limited to ~104 bytes on macOS.
      const home = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'cmx-'));
      roots.push(home);
      const bin = join(home, 'stubbin');
      const muxHome = join(home, '.agent-cockpit', 'mux');
      const socket = join(muxHome, 'mux.sock');
      await mkdir(bin, { recursive: true });
      await mkdir(join(home, '.agent-cockpit'), { recursive: true });
      await writeFile(
        join(bin, 'pgrep'),
        [
          '#!/bin/sh',
          'q="$HOME/pgrep-queue"',
          'echo "$*" >> "$HOME/pgrep-args"',
          's=$(head -n 1 "$q")',
          'if test "$(wc -l < "$q")" -gt 1; then tail -n +2 "$q" > "$q.next"; mv "$q.next" "$q"; fi',
          'if test "$s" = slow; then exec sleep 5; fi',
          'exit "$s"',
        ].join('\n'),
      );
      await writeFile(
        join(bin, 'uname'),
        [
          '#!/bin/sh',
          'if test "$1" = -n; then cat "$HOME/machine"; else exec /usr/bin/uname "$@"; fi',
        ].join('\n'),
      );
      await chmod(join(bin, 'uname'), 0o755);
      await writeFile(join(home, 'machine'), 'box-a\n');
      const node = JSON.stringify(process.execPath);
      await writeFile(
        join(home, '.agent-cockpit', 'cockpit-mux-0.1.0-linux-amd64'),
        [
          '#!/bin/sh',
          'if test "$1" = --socket && test "$3" = ls; then',
          '  sock="$2"',
          `  exec ${node} -e "require('net').connect(process.argv[1]).on('connect', () => { console.log('session-1 connect: connection refused'); process.exit(0); }).on('error', (e) => { console.error('cockpit-mux: connect mux socket: dial unix ' + process.argv[1] + ': connect: ' + (e.code === 'ECONNREFUSED' ? 'connection refused' : e.message)); process.exit(1); })" "$sock"`,
          'fi',
          'sock="$2/mux.sock"',
          'if test -S "$sock"; then echo socket-present >> "$HOME/starts"; else echo socket-absent >> "$HOME/starts"; fi',
          `exec ${node} -e "require('net').createServer().listen(process.argv[1], () => process.exit(0))" "$sock"`,
        ].join('\n'),
      );
      await chmod(join(bin, 'pgrep'), 0o755);
      await chmod(join(home, '.agent-cockpit', 'cockpit-mux-0.1.0-linux-amd64'), 0o755);
      return {
        home,
        socket,
        pgrep: (statuses) => writeFile(join(home, 'pgrep-queue'), statuses.join('\n') + '\n'),
        hostName: async () => {
          try {
            return (await readFile(join(muxHome, 'host-name'), 'utf8')).trim();
          } catch {
            return null;
          }
        },
        recordHostName: async (name) => {
          await mkdir(muxHome, { recursive: true, mode: 0o700 });
          await writeFile(join(muxHome, 'host-name'), `${name}\n`);
        },
        starts: async () => {
          try {
            return (await readFile(join(home, 'starts'), 'utf8')).trim().split('\n');
          } catch {
            return [];
          }
        },
        run: (sourceHash) =>
          new Promise((resolve) => {
            execFile(
              shell,
              ['-c', ensureDaemonCommand(REMOTE_PATH, sourceHash)],
              {
                env: { ...process.env, HOME: home, PATH: `${bin}:${process.env['PATH']}` },
                timeout: 10_000,
              },
              (error, stdout, stderr) => {
                const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
                resolve({ code, stdout, stderr });
              },
            );
          }),
      };
    }

    /** A socket file left by a daemon that no longer runs (bound, nobody listening). */
    async function staleSocket(path: string): Promise<void> {
      await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
      execFileSync(process.execPath, [
        '-e',
        "require('net').createServer().listen(process.argv[1], () => process.exit(0))",
        path,
      ]);
    }

    /** A running daemon: a listener that accepts connections on the socket. */
    async function liveSocket(path: string): Promise<Server> {
      await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
      const server = createServer((c) => c.destroy());
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(path, resolve));
      return server;
    }

    async function isSocket(path: string): Promise<boolean> {
      try {
        return (await stat(path)).isSocket();
      } catch {
        return false;
      }
    }

    it('removes a stale socket (no daemon process, connect refused) and starts the daemon once', async () => {
      const h = await host();
      await staleSocket(h.socket);
      await h.pgrep([1]);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(MUX_STALE_SOCKET_MARKER);
      // The daemon started exactly once, after the stale socket was gone.
      expect(await h.starts()).toEqual(['socket-absent']);
      expect(await isSocket(h.socket)).toBe(true);
      // The liveness check is hostBackend's shared daemon match.
      expect(await readFile(join(h.home, 'pgrep-args'), 'utf8')).toContain(
        `-f [c]ockpit-mux[^ ]* --home ${h.home}/+\\.agent-cockpit/mux`,
      );
      // The start recorded this machine as the home's owner.
      expect(await h.hostName()).toBe('box-a');
    });

    it('never touches a live daemon: no start, no removal, no marker', async () => {
      const h = await host();
      await liveSocket(h.socket);
      await h.pgrep([0]);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain(MUX_STALE_SOCKET_MARKER);
      expect(await h.starts()).toEqual([]);
      expect(await isSocket(h.socket)).toBe(true);
    });

    it('keeps a socket that still accepts connections even when pgrep finds no daemon', async () => {
      const h = await host();
      await liveSocket(h.socket);
      await h.pgrep([1]);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain(MUX_STALE_SOCKET_MARKER);
      expect(await h.starts()).toEqual([]);
      expect(await isSocket(h.socket)).toBe(true);
    });

    it('keeps the socket when pgrep itself fails (unknown is never "no daemon")', async () => {
      const h = await host();
      await staleSocket(h.socket);
      await h.pgrep([2]);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain(MUX_STALE_SOCKET_MARKER);
      expect(await h.starts()).toEqual([]);
      expect(await isSocket(h.socket)).toBe(true);
    });

    it('waits for a starting daemon (process alive, no socket yet) and never starts a second', async () => {
      const h = await host();
      await h.pgrep([0]);
      const pending = h.run();
      await new Promise((r) => setTimeout(r, 300));
      await liveSocket(h.socket);
      const result = await pending;
      expect(result.code).toBe(0);
      expect(await h.starts()).toEqual([]);
    });

    it('fails not-ready, without starting, when a daemon process stays up and never listens', async () => {
      const h = await host();
      await h.pgrep([0]);
      const result = await h.run();
      expect(result.code).toBe(1);
      expect(await h.starts()).toEqual([]);
    });

    it('starts once when a daemon that was exiting (idle restart) is gone', async () => {
      const h = await host();
      await h.pgrep([0, 0, 1]);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(await h.starts()).toEqual(['socket-absent']);
    });

    it('starts on a fresh host, and when pgrep is unavailable and no socket exists (as before)', async () => {
      const fresh = await host();
      await fresh.pgrep([1]);
      expect((await fresh.run()).code).toBe(0);
      expect(await fresh.starts()).toEqual(['socket-absent']);

      const noPgrep = await host();
      await noPgrep.pgrep([127]);
      expect((await noPgrep.run()).code).toBe(0);
      expect(await noPgrep.starts()).toEqual(['socket-absent']);
    });

    it('reports upgrade-required (42) for a running daemon of another build, unchanged', async () => {
      const h = await host();
      await liveSocket(h.socket);
      await writeFile(join(h.home, '.agent-cockpit', 'mux', 'daemon-source-hash'), 'old-hash\n');
      await h.pgrep([0]);
      expect((await h.run('new-hash')).code).toBe(42);
      expect((await h.run('old-hash')).code).toBe(0);
      expect(await h.starts()).toEqual([]);
    });

    it('applies the build check to a daemon that finished starting, not to one it started itself', async () => {
      const starting = await host();
      await mkdir(join(starting.home, '.agent-cockpit', 'mux'), { recursive: true });
      await writeFile(
        join(starting.home, '.agent-cockpit', 'mux', 'daemon-source-hash'),
        'old-hash\n',
      );
      await starting.pgrep([0]);
      const pending = starting.run('new-hash');
      await new Promise((r) => setTimeout(r, 300));
      await liveSocket(starting.socket);
      expect((await pending).code).toBe(42);

      // A stale socket with the pre-crash build recorded: the fresh start is ready.
      const stale = await host();
      await staleSocket(stale.socket);
      await writeFile(
        join(stale.home, '.agent-cockpit', 'mux', 'daemon-source-hash'),
        'old-hash\n',
      );
      await stale.pgrep([1]);
      expect((await stale.run('new-hash')).code).toBe(0);
      expect(await stale.starts()).toEqual(['socket-absent']);
    });
    it('recovers a stale socket its own machine left (recorded host-name matches)', async () => {
      const h = await host();
      await staleSocket(h.socket);
      await h.recordHostName('box-a');
      await h.pgrep([1]);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(MUX_STALE_SOCKET_MARKER);
      expect(await h.starts()).toEqual(['socket-absent']);
    });

    it('never removes or starts when the home names another machine (shared $HOME)', async () => {
      const h = await host();
      await staleSocket(h.socket);
      await h.recordHostName('box-b');
      await h.pgrep([1]);
      const result = await h.run();
      expect(result.code).toBe(44);
      expect(result.stdout).toContain(`${MUX_FOREIGN_HOST_MARKER} box-b`);
      expect(result.stdout).not.toContain(MUX_STALE_SOCKET_MARKER);
      expect(await h.starts()).toEqual([]);
      expect(await isSocket(h.socket)).toBe(true);
      expect(await h.hostName()).toBe('box-b');
    });

    it('prints no marker and starts nothing when the stale socket cannot be removed', async () => {
      const h = await host();
      await staleSocket(h.socket);
      await h.pgrep([1]);
      const dir = join(h.socket, '..');
      await chmod(dir, 0o500);
      try {
        const result = await h.run();
        expect(result.code).toBe(1);
        expect(result.stdout).not.toContain(MUX_STALE_SOCKET_MARKER);
        expect(await h.starts()).toEqual([]);
      } finally {
        await chmod(dir, 0o700);
      }
    });

    it('bounds a hung pgrep: a live socket is kept and the check returns in time', async () => {
      const h = await host();
      await liveSocket(h.socket);
      await h.pgrep(['slow']);
      const began = Date.now();
      const result = await h.run();
      expect(result.code).toBe(0);
      // The stub hangs 5 s; the watchdog ends it after about 1 s.
      expect(Date.now() - began).toBeLessThan(4_500);
      expect(await h.starts()).toEqual([]);
    });

    it('treats a hung pgrep as unknown: a stale-looking socket is kept, nothing starts', async () => {
      const h = await host();
      await staleSocket(h.socket);
      await h.pgrep(['slow']);
      const result = await h.run();
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain(MUX_STALE_SOCKET_MARKER);
      expect(await h.starts()).toEqual([]);
      expect(await isSocket(h.socket)).toBe(true);
    });
  },
);

describe('RemoteMuxLauncher daemon check', () => {
  function provisioned(): ProvisionSession {
    return {
      exists: vi.fn(async () => true),
      mkdirp: vi.fn(async () => {}),
      uploadExecutable: vi.fn(async () => {}),
      replaceExecutable: vi.fn(async () => {}),
      end: vi.fn(),
    };
  }

  it('logs a WARN naming the host when it removed a stale socket', async () => {
    const fake = transport(provisioned());
    fake.exec.mockImplementation(async (command: string) =>
      command === 'uname -sm'
        ? { stdout: 'Linux x86_64\n', stderr: '', code: 0 }
        : command.includes('nohup')
          ? { stdout: `${MUX_STALE_SOCKET_MARKER}\n`, stderr: '', code: 0 }
          : { stdout: '', stderr: '', code: 0 },
    );
    const logs: LogEntry[] = [];
    const unsubscribe = subscribe((e) => logs.push(e));
    try {
      await new RemoteMuxLauncher(
        fake as unknown as RemoteTransport,
        await artifactDir(),
        undefined,
        'me@aimax1',
      ).launch();
    } finally {
      unsubscribe();
    }
    const warn = logs.find((e) => e.level === 'warn' && /stale daemon socket/.test(e.message));
    expect(warn?.message).toContain('me@aimax1');
  });

  it("fails the launch naming the other host when the mux home is not this machine's", async () => {
    const fake = transport(provisioned());
    fake.exec.mockImplementation(async (command: string) =>
      command === 'uname -sm'
        ? { stdout: 'Linux x86_64\n', stderr: '', code: 0 }
        : command.includes('nohup')
          ? { stdout: `${MUX_FOREIGN_HOST_MARKER} box-b\n`, stderr: '', code: 44 }
          : { stdout: '', stderr: '', code: 0 },
    );
    const launch = new RemoteMuxLauncher(
      fake as unknown as RemoteTransport,
      await artifactDir(),
      undefined,
      'me@aimax1',
    ).launch();
    await expect(launch).rejects.toMatchObject({
      name: 'MuxLaunchError',
      phase: 'launch',
      message: expect.stringMatching(/me@aimax1 belongs to another host \(box-b\)/),
    });
    expect(fake.execStream).not.toHaveBeenCalled();
  });

  it('logs nothing when the daemon was simply running', async () => {
    const fake = transport(provisioned());
    const logs: LogEntry[] = [];
    const unsubscribe = subscribe((e) => logs.push(e));
    try {
      await new RemoteMuxLauncher(
        fake as unknown as RemoteTransport,
        await artifactDir(),
        undefined,
        'me@aimax1',
      ).launch();
    } finally {
      unsubscribe();
    }
    expect(logs.filter((e) => /stale daemon socket/.test(e.message))).toEqual([]);
  });

  it('runs one daemon check at a time per host, so concurrent reconnects cannot both start one', async () => {
    const artifacts = await artifactDir();
    let running = 0;
    let overlapped = false;
    const slowCheck = (fake: ReturnType<typeof transport>): void => {
      fake.exec.mockImplementation(async (command: string) => {
        if (command === 'uname -sm') return { stdout: 'Linux x86_64\n', stderr: '', code: 0 };
        if (!command.includes('nohup')) return { stdout: '', stderr: '', code: 0 };
        running += 1;
        if (running > 1) overlapped = true;
        await new Promise((r) => setTimeout(r, 30));
        running -= 1;
        return { stdout: '', stderr: '', code: 0 };
      });
    };
    const a = transport(provisioned());
    const b = transport(provisioned());
    slowCheck(a);
    slowCheck(b);
    await Promise.all([
      new RemoteMuxLauncher(
        a as unknown as RemoteTransport,
        artifacts,
        undefined,
        'me@s13',
      ).launch(),
      new RemoteMuxLauncher(
        b as unknown as RemoteTransport,
        artifacts,
        undefined,
        'me@s13',
      ).launch(),
    ]);
    expect(overlapped).toBe(false);
    expect(a.exec.mock.calls.some(([c]) => String(c).includes('nohup'))).toBe(true);
    expect(b.exec.mock.calls.some(([c]) => String(c).includes('nohup'))).toBe(true);
  });
});

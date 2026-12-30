// @vitest-environment node
/**
 * The holder read of a remote host's running mux daemon (./muxHolders.ts). The probe runs for real in `sh` against a
 * throwaway HOME, with a stand-in binary that answers `bridge` as the daemon's connect would; the read itself goes to
 * the fake daemon with real mux framing. No SSH.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeResumeSpec } from '@shared/agent/terminalCommand';
import { fakeMuxSocketDaemon } from '../local/fakeMuxSocketDaemon';
import {
  connectRunningRemoteMux,
  probeRemoteMux,
  remoteMuxBridgeCommand,
  remoteMuxHarnessPanes,
  type RemoteMuxAccess,
} from './muxHolders';
import { MuxClient } from './muxClient';
import type { DuplexChannel, ExecResult } from './transportTypes';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await chmod(join(root, '.agent-cockpit'), 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

/** `command` as the host's shell runs it, in the account whose HOME is `home`. */
function run(home: string, command: string, first?: string, shell = 'sh'): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const path = first ? `${first}:${process.env['PATH']}` : process.env['PATH'];
    const flags = shell.endsWith('csh') ? ['-f', '-c'] : ['-c'];
    const child = spawn(shell, [...flags, command], { env: { PATH: path, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}

/** What the stand-in binary does for `bridge`. */
type Bridge = 'answers' | 'no-socket' | 'refused' | 'other-exit' | 'denied' | 'crashes' | 'hangs';
const dial = (why: string): string =>
  `echo "cockpit-mux: connect mux socket: dial unix /h/.agent-cockpit/mux/mux.sock: connect: ${why}" >&2; exit 1`;
const BODY: Record<Bridge, string> = {
  answers: 'exit 0',
  'no-socket': dial('no such file or directory'),
  refused: dial('connection refused'),
  denied: dial('permission denied'),
  'other-exit': dial('no such file or directory').replace('exit 1', 'exit 2'),
  crashes: 'echo "panic: something" >&2; exit 2',
  hangs: 'exec sleep 5',
};

async function host(options: { base?: boolean; mux?: boolean; store?: boolean; bridge?: Bridge | null } = {}) {
  const { base = true, mux = true, store = false, bridge = 'answers' } = options;
  const home = await mkdtemp(join(tmpdir(), 'mxh-'));
  roots.push(home);
  if (base) await mkdir(join(home, '.agent-cockpit'), { recursive: true });
  if (base && mux) await mkdir(join(home, '.agent-cockpit', 'mux'), { recursive: true });
  if (store) await writeFile(join(home, '.agent-cockpit', 'mux', 'state.db'), '');
  if (base && bridge) {
    const bin = join(home, '.agent-cockpit', 'cockpit-mux');
    await writeFile(bin, `#!/bin/sh\necho "$*" >> "$HOME/ran"\n${BODY[bridge]}\n`, { mode: 0o755 });
  }
  const daemon = fakeMuxSocketDaemon();
  const streams: string[] = [];
  const execs: string[] = [];
  const closed: boolean[] = [];
  const access: RemoteMuxAccess = {
    exec: (command) => {
      execs.push(command);
      return run(home, command);
    },
    execStream: async (command) => {
      streams.push(command);
      const at = closed.push(false) - 1;
      const channel: DuplexChannel = { ...daemon.channel(), close: () => void (closed[at] = true) };
      return channel;
    },
  };
  /** Every argument list the binary on the host was run with. */
  const ran = async (): Promise<string[]> =>
    (await readFile(join(home, 'ran'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return { home, daemon, access, streams, execs, closed, ran };
}

/** The machine name the mux home records (the launcher writes it before it starts a daemon). */
const ownedBy = (h: { home: string }, name: string): Promise<void> => writeFile(join(h.home, '.agent-cockpit', 'mux', 'host-name'), `${name}\n`);
const HERE = hostname();

const spec = (sessionId: string): Uint8Array =>
  new TextEncoder().encode(JSON.stringify({ v: 1, harness: 'claude', sessionId, cwd: '/srv/app' }));
const read = (h: { access: RemoteMuxAccess }, timeoutMs = 2_000) => remoteMuxHarnessPanes(h.access, 'deploy@one.invalid:22', timeoutMs);

describe('what runs on the host', () => {
  it('reads every project\'s harness windows of a running daemon, with their panes, and closes its channel', async () => {
    const h = await host();
    h.daemon.put({ projectId: 'p1', paneId: 'pane-a', key: 'a', spec: spec('sess-a'), exited: false, kind: 'terminal' });
    h.daemon.put({ projectId: 'p2', paneId: 'pane-b', key: 'b', spec: spec('sess-b'), exited: true, kind: 'terminal' });
    await expect(read(h)).resolves.toEqual([
      { harness: 'claude', sessionId: 'sess-a', projectId: 'p1', paneId: 'pane-a' },
      { harness: 'claude', sessionId: 'sess-b', projectId: 'p2', paneId: 'pane-b' },
    ]);
    // The list names no project; each topology names its own.
    expect(h.daemon.requests.filter((r) => r.method === 'session.list')).toEqual([{ method: 'session.list', projectId: undefined }]);
    expect(h.closed).toEqual([true]);
  });

  it('counts a grok window there beside Claude, Codex and Pi ones: none dropped, the read not failed', async () => {
    const h = await host();
    const stored = (harness: 'claude' | 'codex' | 'pi' | 'grok') =>
      encodeResumeSpec({ harness, cwd: '/srv/app', resume: `sess-${harness}-1`, ...(harness === 'grok' ? { exe: '/opt/grok/bin/grok' } : {}) });
    const harnesses = ['grok', 'claude', 'codex', 'pi'] as const;
    for (const harness of harnesses) {
      h.daemon.put({ projectId: 'p1', paneId: `pane-${harness}`, key: harness, spec: stored(harness), exited: false, kind: 'terminal' });
    }
    await expect(read(h)).resolves.toEqual(
      harnesses.map((harness) => ({ harness, sessionId: `sess-${harness}-1`, projectId: 'p1', paneId: `pane-${harness}` })),
    );
  });

  it('only ever runs `bridge` on the host: nothing that starts, upgrades or stops a daemon', async () => {
    const h = await host();
    await read(h);
    expect(h.streams).toEqual([remoteMuxBridgeCommand()]);
    expect(await h.ran()).toEqual([expect.stringMatching(/^--home .*\/\.agent-cockpit\/mux bridge$/)]);
    for (const command of [...h.execs, ...h.streams]) expect(command).not.toMatch(/nohup|upgrade|shutdown|\brm\b|mkdir|chmod/);
    expect(h.daemon.requests.map((r) => r.method)).not.toContain('mux.upgrade');
  });
});

describe('no daemon runs: nothing is held', () => {
  it.each<[string, Parameters<typeof host>[0]]>([
    ['no app directory on the account', { base: false }],
    ['no mux home (a host no terminal was ever opened on)', { mux: false, bridge: null }],
    ['no socket', { bridge: 'no-socket' }],
    ['a socket nothing listens on', { bridge: 'refused' }],
  ])('%s', async (_name, options) => {
    const h = await host(options);
    await expect(read(h)).resolves.toEqual([]);
    await expect(probeRemoteMux(h.access, 2_000)).resolves.toBe('stopped');
    expect(h.streams).toEqual([]);
  });

  it('says a stopped daemon kept its store', async () => {
    const h = await host({ bridge: 'no-socket', store: true });
    await expect(probeRemoteMux(h.access, 2_000)).resolves.toBe('stopped-with-store');
    await expect(connectRunningRemoteMux(h.access, 2_000)).resolves.toBeNull();
  });

  it('tries a refused connect three times before it counts, and a missing socket once', async () => {
    const refused = await host({ bridge: 'refused' });
    await probeRemoteMux(refused.access, 2_000);
    expect(refused.execs).toHaveLength(3);
    const missing = await host({ bridge: 'no-socket' });
    await probeRemoteMux(missing.access, 2_000);
    expect(missing.execs).toHaveLength(1);
  });
});

describe('a mux home shared with another machine', () => {
  it.each<[Bridge, boolean]>([
    ['no-socket', false],
    ['refused', false],
    ['no-socket', true],
    ['refused', true],
  ])('%s, store kept %s: a home naming another machine refuses', async (bridge, store) => {
    const h = await host({ bridge, store });
    await ownedBy(h, 'another-machine');
    await expect(read(h)).rejects.toThrow(/in use by another machine \(another-machine\)/);
    await expect(probeRemoteMux(h.access, 2_000)).rejects.toThrow(/another machine/);
    expect(h.streams).toEqual([]);
  });

  it('a name that is empty is another machine too', async () => {
    const h = await host({ bridge: 'no-socket' });
    await ownedBy(h, '');
    await expect(read(h)).rejects.toThrow(/in use by another machine/);
  });

  it.each<[Bridge]>([['no-socket'], ['refused']])('%s: a home naming this machine holds nothing', async (bridge) => {
    const h = await host({ bridge });
    await ownedBy(h, HERE);
    await expect(read(h)).resolves.toEqual([]);
  });

  it('a running daemon is read whatever the home records', async () => {
    const h = await host();
    await ownedBy(h, 'another-machine');
    await expect(read(h)).resolves.toEqual([]);
    expect(h.streams).toHaveLength(1);
  });

  it('a host-name that cannot be read refuses, as does a uname that fails', async () => {
    const unreadable = await host({ bridge: 'no-socket' });
    await mkdir(join(unreadable.home, '.agent-cockpit', 'mux', 'host-name'));
    await expect(read(unreadable)).rejects.toThrow(/which machine .* could not be read/);
    const dangling = await host({ bridge: 'no-socket' });
    await symlink(join(dangling.home, 'gone'), join(dangling.home, '.agent-cockpit', 'mux', 'host-name'));
    await expect(read(dangling)).rejects.toThrow(/could not be read/);
    const nameless = await host({ bridge: 'no-socket' });
    await ownedBy(nameless, HERE);
    const bin = join(nameless.home, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'uname'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const access: RemoteMuxAccess = { ...nameless.access, exec: (command) => run(nameless.home, command, bin) };
    await expect(remoteMuxHarnessPanes(access, 'h', 2_000)).rejects.toThrow(/could not be read/);
  });

  it.skipIf(process.getuid?.() === 0)('a mux home that cannot be searched refuses: its host-name is not "absent"', async () => {
    const h = await host({ bridge: 'no-socket' });
    await ownedBy(h, 'another-machine');
    const mux = join(h.home, '.agent-cockpit', 'mux');
    await chmod(mux, 0o000);
    try {
      await expect(read(h)).rejects.toThrow(/could not tell/);
    } finally {
      await chmod(mux, 0o700);
    }
  });
});

describe('the login shell of the account', () => {
  it.skipIf(!existsSync('/bin/tcsh'))('csh-family: the probe reaches sh and answers', async () => {
    const h = await host({ bridge: 'no-socket', store: true });
    await ownedBy(h, HERE);
    const access: RemoteMuxAccess = { ...h.access, exec: (command) => run(h.home, command, undefined, '/bin/tcsh') };
    await expect(probeRemoteMux(access, 2_000)).resolves.toBe('stopped-with-store');
    await ownedBy(h, 'another-machine');
    await expect(probeRemoteMux(access, 2_000)).rejects.toThrow(/another machine/);
  });
});

describe('everything else refuses', () => {
  it.each<[string, Parameters<typeof host>[0]]>([
    ['a connect that fails another way', { bridge: 'denied' }],
    ['a binary that fails', { bridge: 'crashes' }],
    ['the dial line with another exit', { bridge: 'other-exit' }],
    ['a mux home with no binary', { bridge: null }],
  ])('%s', async (_name, options) => {
    const h = await host(options);
    await expect(read(h)).rejects.toThrow(/terminal tabs on deploy@one\.invalid:22 could not be read: could not tell/);
    expect(h.streams).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('an app directory that cannot be searched is not "no mux home"', async () => {
    const h = await host({ mux: false, bridge: null });
    await chmod(join(h.home, '.agent-cockpit'), 0o000);
    await expect(read(h)).rejects.toThrow(/could not tell/);
  });

  it('a HOME that is not a directory', async () => {
    const h = await host();
    const access: RemoteMuxAccess = { ...h.access, exec: (command) => run(join(h.home, 'gone'), command) };
    await expect(remoteMuxHarnessPanes(access, 'h', 2_000)).rejects.toThrow(/could not tell/);
  });

  it('a command that hangs, one the transport cut off, and a transport failure', async () => {
    const h = await host({ bridge: 'hangs' });
    await expect(read(h, 300)).rejects.toThrow(/timed out/);
    const cut: RemoteMuxAccess = { ...h.access, exec: async () => ({ stdout: '', stderr: '', code: null }) };
    await expect(remoteMuxHarnessPanes(cut, 'h', 300)).rejects.toThrow(/exit unknown/);
    const down: RemoteMuxAccess = {
      ...h.access,
      exec: async () => {
        throw new Error('SSH client is not connected');
      },
    };
    await expect(remoteMuxHarnessPanes(down, 'h', 300)).rejects.toThrow(/SSH client is not connected/);
  });

  it('a channel that does not open, or opens late (and is then closed)', async () => {
    const h = await host();
    const failing: RemoteMuxAccess = {
      ...h.access,
      execStream: async () => {
        throw new Error('channel open failed');
      },
    };
    await expect(remoteMuxHarnessPanes(failing, 'h', 2_000)).rejects.toThrow(/channel open failed/);
    let open!: (channel: DuplexChannel) => void;
    let closed = false;
    const slow: RemoteMuxAccess = { ...h.access, execStream: () => new Promise((resolve) => (open = resolve)) };
    await expect(remoteMuxHarnessPanes(slow, 'h', 500)).rejects.toThrow(/channel timed out/);
    open({ ...h.daemon.channel(), close: () => void (closed = true) });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(true);
  });

  it('a daemon that cannot be read, answers nonsense, never answers, or lists a pane with no id', async () => {
    const h = await host();
    h.daemon.put({ projectId: 'p1', key: 'a', spec: spec('sess-a'), exited: false, kind: 'terminal' });
    h.daemon.fail = { method: 'session.topology', error: 'mux daemon busy' };
    await expect(read(h)).rejects.toThrow(/mux daemon busy/);
    h.daemon.fail = null;
    h.daemon.reply = { method: 'session.list', value: { sessions: null } };
    await expect(read(h)).rejects.toThrow(/no sessions list/);
    h.daemon.reply = null;
    h.daemon.omitProjectIds = true;
    await expect(read(h)).rejects.toThrow(/without its project/);
    h.daemon.omitProjectIds = false;
    h.daemon.hang = 'session.list';
    await expect(read(h, 500)).rejects.toThrow(/timed out/);
    h.daemon.hang = null;
    h.daemon.put({ projectId: 'p3', paneId: '', key: 'c', spec: spec('sess-c'), exited: false, kind: 'terminal' });
    await expect(read(h)).rejects.toThrow(/pane without its id/);
    // Every channel the read opened was closed, the failed reads included.
    expect(h.closed.every(Boolean)).toBe(true);
  });

  it('a daemon that cannot be shown to keep specs, naming the host', async () => {
    const h = await host();
    h.daemon.respawn = 'old';
    await expect(read(h)).rejects.toThrow(/multiplexer on deploy@one\.invalid:22 is older than this app.*open a terminal on that host/);
    h.daemon.respawn = 'accepts';
    await expect(read(h)).rejects.toThrow(/cannot be trusted/);
  });
});

/**
 * OPT-IN, with a real cockpit-mux binary of this machine (`COCKPIT_MUX_HOLDERS_LIVE=<file of cockpit-mux/dist>`), in a
 * throwaway HOME laid out as a host's account: what `bridge` answers when nothing runs, and a read of a running daemon.
 * The daemon is started on an owner pipe and ends when it closes; nothing is signalled.
 */
const LIVE = process.env['COCKPIT_MUX_HOLDERS_LIVE'];
describe.skipIf(!LIVE)('against a real cockpit-mux', () => {
  it('reads "stopped" without starting anything, then a running daemon\'s windows', { timeout: 20_000 }, async () => {
    const home = await mkdtemp(join('/tmp', 'mxl-'));
    roots.push(home);
    const mux = join(home, '.agent-cockpit', 'mux');
    const bin = join(home, '.agent-cockpit', 'cockpit-mux');
    await mkdir(mux, { recursive: true, mode: 0o700 });
    await copyFile(LIVE!, bin);
    await chmod(bin, 0o755);
    const access: RemoteMuxAccess = {
      exec: (command) => run(home, command),
      execStream: async (command) => {
        const child = spawn('sh', ['-c', command], { env: { PATH: process.env['PATH'], HOME: home } });
        return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr };
      },
    };
    await expect(probeRemoteMux(access, 5_000)).resolves.toBe('stopped');
    await expect(remoteMuxHarnessPanes(access, 'h', 5_000)).resolves.toEqual([]);
    await expect(stat(join(mux, 'mux.sock'))).rejects.toThrow(/ENOENT/);
    await expect(stat(join(mux, 'state.db'))).rejects.toThrow(/ENOENT/);

    const daemon = spawn(bin, ['--home', mux, '--owner-fd', '3'], { env: { PATH: process.env['PATH'], HOME: home }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    const gone = new Promise<void>((resolve) => daemon.once('exit', () => resolve()));
    try {
      for (let i = 0; i < 100 && (await probeRemoteMux(access, 5_000)) !== 'running'; i += 1) await new Promise((r) => setTimeout(r, 50));
      await expect(probeRemoteMux(access, 5_000)).resolves.toBe('running');
      const client = new MuxClient((await connectRunningRemoteMux(access, 5_000))!, 'p1');
      client.open();
      await client.request('session.create', { command: '/bin/sleep', args: ['30'], cwd: home, key: 'h1', resume_spec: spec('sess-live') });
      await expect(remoteMuxHarnessPanes(access, 'h', 5_000)).resolves.toEqual([
        { harness: 'claude', sessionId: 'sess-live', projectId: 'p1', paneId: expect.stringMatching(/.+/) },
      ]);
      const listed = await client.request<{ sessions: Array<{ session_id: string }> }>('session.list', {});
      for (const s of listed.sessions) await client.request('session.destroy', { session_id: s.session_id });
      client.close();
    } finally {
      (daemon.stdio[3] as Writable).end();
      await gone;
    }
    // Stopped again, its store kept.
    await expect(probeRemoteMux(access, 5_000)).resolves.toBe('stopped-with-store');
    // The same home recording another machine: its daemon may run there.
    await writeFile(join(mux, 'host-name'), 'another-machine\n');
    await expect(remoteMuxHarnessPanes(access, 'h', 5_000)).rejects.toThrow(/another machine/);
  });
});

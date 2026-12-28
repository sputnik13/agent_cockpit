/**
 * Host-key verification through the REAL `Ssh2Transport` against a throwaway OpenSSH `sshd`.
 *
 * The sshd binds 127.0.0.1 on an ephemeral port only, with a temp host key, a temp authorized
 * client key and a temp known_hosts; nothing of the machine's `~/.ssh`, profile or any remote
 * host takes part. The test starts the sshd through a small supervisor child that stops the
 * sshd and removes the temp directory when this worker is gone (even after SIGKILL), and
 * stops exactly the pid it started.
 *
 * It SKIPS, with the reason in the test names and the skip note, when `sshd` or `ssh-keygen`
 * is missing or the sshd cannot start unprivileged on this machine.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect as netConnect, createServer } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from 'vitest';
import type { RemoteConnectionSpec } from '../types';
import { HostKeyTrust, type HostKeyQuestion } from './knownHosts';
import type { ResolvedSshTarget } from './sshConfigResolve';
import { Ssh2Transport } from './transport';
import { RemoteTransportError } from './transportTypes';

const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd', '/usr/bin/sshd'].find((p) =>
  existsSync(p),
);
const keygenOk = spawnSync('ssh-keygen', ['-?'], { encoding: 'utf8' }).error === undefined;
const missing = !SSHD ? 'no sshd binary found' : !keygenOk ? 'ssh-keygen is not available' : null;

/**
 * Runs as `node -e`: spawns sshd, and when the parent pid is gone (or on SIGTERM, or when sshd
 * exits) kills that sshd, removes the temp directory and exits. argv: sshd, config, root, parent.
 */
const SUPERVISOR = `
const { spawn } = require('node:child_process');
const { rmSync } = require('node:fs');
const [sshd, config, root, parent] = process.argv.slice(1);
const child = spawn(sshd, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'inherit'] });
let done = false;
const finish = (code) => {
  if (done) return;
  done = true;
  try { child.kill('SIGKILL'); } catch {}
  try { rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(code);
};
child.on('error', () => finish(1));
child.on('exit', (code) => finish(code ?? 1));
process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch {} setTimeout(() => finish(0), 2000).unref(); });
setInterval(() => {
  try { process.kill(Number(parent), 0); } catch { finish(0); }
}, 500);
`;

const keygen = (args: string[]): string => {
  const r = spawnSync('ssh-keygen', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ssh-keygen ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
const pubOf = (file: string): string => readFileSync(`${file}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');

interface Server {
  port: number;
  child: ChildProcess;
}

let root = '';
let server: Server | null = null;
let skipReason: string | null = missing;
let serverKey = '';
let decoyKey = '';
let clientKeyFile = '';

async function startSshd(): Promise<void> {
  root = mkdtempSync(join(tmpdir(), 'sshd-hostkey-'));
  const hk = join(root, 'host_key');
  const decoy = join(root, 'decoy_key');
  clientKeyFile = join(root, 'client_key');
  keygen(['-q', '-t', 'ed25519', '-N', '', '-f', hk]);
  keygen(['-q', '-t', 'ed25519', '-N', '', '-f', decoy]);
  keygen(['-q', '-t', 'ed25519', '-N', '', '-f', clientKeyFile]);
  serverKey = pubOf(hk);
  decoyKey = pubOf(decoy);
  writeFileSync(join(root, 'authorized_keys'), readFileSync(`${clientKeyFile}.pub`));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await freePort();
    writeFileSync(
      join(root, 'sshd_config'),
      [
        'ListenAddress 127.0.0.1',
        `Port ${port}`,
        `HostKey ${hk}`,
        `PidFile ${join(root, 'sshd.pid')}`,
        `AuthorizedKeysFile ${join(root, 'authorized_keys')}`,
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'PubkeyAuthentication yes',
        'UsePAM no',
        'StrictModes no',
        'LogLevel ERROR',
        '',
      ].join('\n'),
    );
    const child = spawn(
      process.execPath,
      ['-e', SUPERVISOR, SSHD!, join(root, 'sshd_config'), root, String(process.pid)],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr!.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    let exited = false;
    let spawnError = '';
    child.once('error', (e) => {
      spawnError = e.message;
      exited = true;
    });
    child.once('exit', () => {
      exited = true;
    });
    const deadline = Date.now() + 5000;
    let up = false;
    while (Date.now() < deadline && !exited && !up) {
      // Ready only when the listener sends an SSH banner (a foreign listener does not).
      up = await new Promise<boolean>((resolve) => {
        const probe = netConnect({ host: '127.0.0.1', port });
        const timer = setTimeout(() => {
          probe.destroy();
          resolve(false);
        }, 1000);
        probe.once('data', (d: Buffer) => {
          clearTimeout(timer);
          probe.destroy();
          resolve(d.toString().startsWith('SSH-'));
        });
        probe.once('error', () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      if (up && exited) up = false;
      if (!up) await new Promise((r) => setTimeout(r, 50));
    }
    if (up) {
      server = { port, child };
      return;
    }
    if (!exited) child.kill('SIGTERM');
    if (spawnError) {
      skipReason = `sshd cannot be started: ${spawnError}`;
      return;
    }
    if (!/Address already in use/i.test(stderr)) {
      skipReason = `sshd cannot run unprivileged here: ${stderr.trim().split('\n').pop() || 'exited at once'}`;
      return;
    }
  }
  skipReason = 'sshd could not bind an ephemeral port';
}

beforeAll(async () => {
  if (skipReason) return;
  try {
    await startSshd();
  } catch (err) {
    skipReason = `sshd setup failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}, 30_000);

afterAll(async () => {
  // Stop only the sshd this file started, through its own handle.
  if (server && server.child.exitCode === null && server.child.signalCode === null) {
    const gone = new Promise<void>((resolve) => server!.child.once('exit', () => resolve()));
    server.child.kill('SIGTERM');
    await gone;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

let tmp: string;
let prevAuthSock: string | undefined;
let prevHome: string | undefined;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'sshd-hostkey-case-'));
  prevAuthSock = process.env.SSH_AUTH_SOCK;
  prevHome = process.env.HOME;
  delete process.env.SSH_AUTH_SOCK;
  process.env.HOME = join(tmp, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = prevAuthSock;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
});

class RealTransport extends Ssh2Transport {
  constructor(private readonly trust: HostKeyTrust) {
    super();
  }
  protected override hostKeyTrust(): HostKeyTrust {
    return this.trust;
  }
}

interface Case {
  t: RealTransport;
  known: string;
  pins: string;
  questions: HostKeyQuestion[];
  connect(tofu?: boolean): Promise<void>;
}

/** `lines` use `{P}` for the sshd's `[127.0.0.1]:port`; `hash` rewrites the file with `ssh-keygen -H`. */
function makeCase(lines: string[], opts: { hash?: boolean } = {}): Case {
  const known = join(tmp, 'known_hosts');
  const pins = join(tmp, 'profile', 'ssh_known_hosts');
  const port = server!.port;
  writeFileSync(known, `${lines.map((l) => l.replaceAll('{P}', `[127.0.0.1]:${port}`)).join('\n')}\n`);
  if (opts.hash) keygen(['-H', '-f', known]);
  const questions: HostKeyQuestion[] = [];
  const trust = new HostKeyTrust({
    pinnedPath: () => pins,
    confirm: async (q) => {
      questions.push(q);
      return true;
    },
    notify: () => undefined,
  });
  const t = new RealTransport(trust);
  const spec: RemoteConnectionSpec = { kind: 'remote', host: '127.0.0.1', user: userInfo().username, port, remotePath: '/' };
  const target: ResolvedSshTarget = {
    host: '127.0.0.1',
    port,
    user: spec.user,
    identityPath: clientKeyFile,
    resolvedHostName: false,
  };
  return {
    t,
    known,
    pins,
    questions,
    connect: (tofu) =>
      t.connect(spec, {
        target,
        readyTimeoutMs: 10_000,
        hostKeyPolicy: tofu === undefined ? { knownHostsPath: known } : { knownHostsPath: known, tofu },
      }),
  };
}

async function hostkeyRefusal(connecting: Promise<void>): Promise<RemoteTransportError> {
  const err = await connecting.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RemoteTransportError);
  expect((err as RemoteTransportError).phase).toBe('hostkey');
  return err as RemoteTransportError;
}

const title = missing ? `host keys against a real sshd (SKIPPED: ${missing})` : 'host keys against a real sshd';

describe(title, () => {
  // A start failure is known only after beforeAll, so each test skips itself with the reason.
  const guard = (ctx: { skip: (note?: string) => never }): void => {
    if (skipReason) ctx.skip(`SKIPPED: ${skipReason}`);
  };
  const open: RealTransport[] = [];
  const track = (c: Case): Case => {
    open.push(c.t);
    return c;
  };
  afterEach(async () => {
    for (const t of open.splice(0)) await t.disconnect().catch(() => undefined);
  });

  it('a hashed entry with a different key is rejected', async (ctx) => {
    guard(ctx);
    const c = track(makeCase([`{P} ${decoyKey}`], { hash: true }));
    expect(readFileSync(c.known, 'utf8')).toMatch(/^\|1\|/);
    const err = await hostkeyRefusal(c.connect());
    expect(err.message).toContain('CHANGED');
    expect(c.questions).toEqual([]);
    expect(existsSync(c.pins)).toBe(false);
  });

  it('a hashed entry with the presented key connects (a real handshake and authentication)', async (ctx) => {
    guard(ctx);
    const c = track(makeCase([`{P} ${serverKey}`], { hash: true }));
    await c.connect();
    expect(c.t.state()).toBe('connected');
    expect(c.questions).toEqual([]);
  });

  it('the plaintext mismatch is still rejected', async (ctx) => {
    guard(ctx);
    const c = track(makeCase([`{P} ${decoyKey}`]));
    expect((await hostkeyRefusal(c.connect())).message).toContain('CHANGED');
    expect(c.questions).toEqual([]);
  });

  it('a wildcard pattern is evaluated: its key connects, another key is rejected', async (ctx) => {
    guard(ctx);
    const ok = track(makeCase([`[127.0.0.*]:${server?.port ?? 0} ${serverKey}`]));
    await ok.connect();
    expect(ok.t.state()).toBe('connected');
    const bad = track(makeCase([`[127.0.0.*]:${server?.port ?? 0} ${decoyKey}`]));
    expect((await hostkeyRefusal(bad.connect())).message).toContain('CHANGED');
    expect(bad.questions).toEqual([]);
  });

  it('a negated pattern takes the host out of the line: the host is unknown, so the user is asked', async (ctx) => {
    guard(ctx);
    const p = server?.port ?? 0;
    const c = track(makeCase([`[127.0.0.*]:${p},![127.0.0.1]:${p} ${decoyKey}`]));
    await c.connect();
    expect(c.t.state()).toBe('connected');
    expect(c.questions).toHaveLength(1);
  });

  it('a @revoked key is rejected even when a plain entry records it, and nobody is asked', async (ctx) => {
    guard(ctx);
    const c = track(makeCase([`{P} ${serverKey}`, `@revoked * ${serverKey}`]));
    expect((await hostkeyRefusal(c.connect())).message).toContain('revoked');
    expect(c.questions).toEqual([]);
    expect(existsSync(c.pins)).toBe(false);
  });

  it('an unknown host is refused in the verifier, asked about once, recorded on yes, then a second handshake connects', async (ctx) => {
    guard(ctx);
    const c = track(makeCase([`other.example.test ${decoyKey}`]));
    await c.connect();
    expect(c.t.state()).toBe('connected');
    expect(c.questions).toHaveLength(1);
    expect(c.questions[0]).toMatchObject({ host: '127.0.0.1', port: server!.port });
    expect(readFileSync(c.pins, 'utf8').startsWith(`[127.0.0.1]:${server!.port} ${serverKey}`)).toBe(true);
    // Once recorded: no further question.
    await c.t.disconnect();
    await c.connect();
    expect(c.questions).toHaveLength(1);
  });

  it('an unknown host under a no-first-use policy is refused without a question', async (ctx) => {
    guard(ctx);
    const c = track(makeCase([`other.example.test ${decoyKey}`]));
    expect((await hostkeyRefusal(c.connect(false))).message).toContain('is not a known host');
    expect(c.questions).toEqual([]);
    expect(existsSync(c.pins)).toBe(false);
  });
});

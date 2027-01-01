/**
 * RemoteTransport interface-conformance tests with ssh2 stubbed via the protected
 * `createClient()` seam — no live SSH host. The suite runs twice: against
 * `Ssh2Transport` directly and against `SharedHostTransport` (what
 * `createRemoteTransport()` returns) over a host pool of `Ssh2Transport`s. Asserts:
 *   - connect builds the expected config for privateKey and for agent fallback,
 *     and errors when neither is available (FR7);
 *   - the installed hostVerifier rejects a mismatched key with phase 'hostkey',
 *     and an unknown host connects only after the user's yes recorded its key
 *     (FR8; the host-key rules themselves are in transport.hostkey.test.ts);
 *   - exec captures stdout/stderr separately, returns code (null on signal),
 *     never rejects on non-zero, rejects when not connected (OQ-3);
 *   - execStream delivers raw bytes: a >0x7E powerline sequence
 *     (0xE2 0x96 0x88) survives unmodified end to end (FR4);
 *   - no channel asks the server for a PTY, and the transport has no member
 *     that could.
 */
import { EventEmitter } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, Socket, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_BYTES_CAP } from '@shared/providers/fileBytesCap';
import type { RemoteConnectionSpec } from '../types';
import { Ssh2Transport } from './transport';
import { HostKeyTrust } from './knownHosts';
import { HostLinkPool, LONG_LIVED_CHANNEL_BUDGET, SSH_KEEPALIVE } from './hostLink';
import { SharedHostTransport } from './sharedTransport';
import {
  ChannelOpenRefusedError,
  RemoteTransportError,
  type DuplexChannel,
  type RemoteTransport,
} from './transportTypes';
import { readFileBytesOverTransport } from './index';

/** A fake ssh2 exec/shell channel: an EventEmitter with write/close/setWindow + stderr. */
class FakeChannel extends EventEmitter {
  written: Array<string | Uint8Array> = [];
  closed = false;
  setWindowArgs: number[] | null = null;
  readonly stderr = new EventEmitter();
  write(data: string | Uint8Array): boolean {
    this.written.push(data);
    return true;
  }
  close(): void {
    this.closed = true;
  }
  end(): void {
    this.closed = true;
  }
  setWindow(rows: number, cols: number, height: number, width: number): void {
    this.setWindowArgs = [rows, cols, height, width];
  }
}

interface ExecCall {
  command: string;
  opts: Record<string, unknown> | null;
  channel: FakeChannel;
}

/** A fake ssh2 SFTP read stream — a REAL Readable so the transport's
 *  `.once('close', ...)` / `.once('error', ...)` wiring behaves exactly as it
 *  would against a genuine ssh2 ReadStream. `failImmediately` simulates a
 *  mid-read failure (emits 'error' instead of ever pushing data). */
class FakeSftpReadStream extends Readable {
  private sent = false;
  constructor(
    private readonly chunk: Buffer,
    private readonly failImmediately: boolean,
  ) {
    super();
  }
  override _read(): void {
    if (this.failImmediately) {
      queueMicrotask(() => this.emit('error', new Error('simulated SFTP read failure')));
      return;
    }
    if (!this.sent) {
      this.sent = true;
      this.push(this.chunk);
      return;
    }
    this.push(null);
  }
}

/** Structural stand-in for ssh2's `Stats` (only the members `Ssh2Transport.stat`
 *  actually reads). Deliberately NOT `import('ssh2').Stats` — this test stays
 *  off the single-ssh2-import-site invariant just like every other file. */
interface FakeStats {
  size: number;
  mtime: number;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** An SFTP status error the way ssh2 builds it: an Error whose `code` is the status code. */
function sftpStatusError(message: string, code: number): Error {
  return Object.assign(new Error(message), { code });
}

/** A fake ssh2 `SFTPWrapper`: `stat`/`createReadStream` over a canned buffer,
 *  plus an `end()` call counter so tests can assert the D2 channel-per-call
 *  lifecycle (opened fresh per operation, released exactly once). An event
 *  emitter, as the real one is (the transport listens for its `close`). */
class FakeSftp extends EventEmitter {
  endCallCount = 0;
  fastPutCalls: Array<{ localPath: string; remotePath: string }> = [];
  chmodCalls: Array<{ path: string; mode: number | string }> = [];
  /** `ext_openssh_rename` (posix-rename) calls. */
  renameCalls: Array<{ source: string; destination: string }> = [];
  plainRenameCalls: Array<{ source: string; destination: string }> = [];
  unlinkCalls: string[] = [];
  /** The paths that exist on the fake host (uploads add, renames/unlinks move/remove),
   *  so a test can assert exactly what a failed or fallback replace leaves behind. */
  files = new Set<string>();
  /** How `ext_openssh_rename` behaves. */
  posixRename: 'ok' | 'not-advertised' | 'op-unsupported' | 'fails' = 'ok';
  failFastPut = false;
  failChmod = false;
  failPlainRename = false;
  /** Makes unlink of the matching paths fail with something other than "no such file". */
  failUnlink: ((path: string) => boolean) | null = null;
  /** Options passed to the most recent createReadStream() call on this
   *  session — lets a test assert NO range was requested. */
  lastReadStreamOpts: { start?: number; end?: number } | undefined;
  constructor(
    private readonly data: Buffer,
    private readonly missing: boolean,
    private readonly streamFails: boolean,
  ) {
    super();
  }

  stat(path: string, cb: (err: Error | undefined, stats?: FakeStats) => void): void {
    queueMicrotask(() => {
      if (this.missing) {
        cb(new Error(`no such file: ${path}`));
        return;
      }
      cb(undefined, {
        size: this.data.length,
        mtime: 1_700_000_000, // seconds since epoch (ssh2 convention)
        isDirectory: () => false,
        isFile: () => true,
      });
    });
  }

  realpath(path: string, cb: (err: Error | undefined, resolved?: string) => void): void {
    queueMicrotask(() => {
      if (this.missing) cb(new Error(`no such file: ${path}`));
      else cb(undefined, path.replace('/srv/link', '/srv/checkout'));
    });
  }

  createReadStream(_path: string, opts?: { start?: number; end?: number }): FakeSftpReadStream {
    this.lastReadStreamOpts = opts;
    const start = opts?.start ?? 0;
    const end = opts?.end ?? this.data.length - 1;
    return new FakeSftpReadStream(this.data.subarray(start, end + 1), this.streamFails);
  }

  fastPut(localPath: string, remotePath: string, cb: (err?: Error) => void): void {
    this.fastPutCalls.push({ localPath, remotePath });
    queueMicrotask(() => {
      this.files.add(remotePath); // a failed transfer leaves a partial file behind
      cb(this.failFastPut ? sftpStatusError('Failure', 4) : undefined);
    });
  }

  chmod(path: string, mode: number | string, cb: (err?: Error) => void): void {
    this.chmodCalls.push({ path, mode });
    queueMicrotask(() => cb(this.failChmod ? sftpStatusError('Permission denied', 3) : undefined));
  }

  /** `posix-rename@openssh.com`: replaces an existing destination atomically. ssh2
   *  throws SYNCHRONOUSLY when the server did not advertise the extension. */
  ext_openssh_rename(source: string, destination: string, cb: (err?: Error) => void): void {
    this.renameCalls.push({ source, destination });
    if (this.posixRename === 'not-advertised') {
      throw new Error('Server does not support this extended request');
    }
    queueMicrotask(() => {
      if (this.posixRename === 'op-unsupported') {
        cb(sftpStatusError('Operation unsupported', 8));
      } else if (this.posixRename === 'fails') {
        cb(sftpStatusError('Permission denied', 3));
      } else {
        this.files.delete(source);
        this.files.add(destination);
        cb();
      }
    });
  }

  /** Plain SFTP v3 `rename`: refuses an existing destination. */
  rename(source: string, destination: string, cb: (err?: Error) => void): void {
    this.plainRenameCalls.push({ source, destination });
    queueMicrotask(() => {
      if (this.failPlainRename || this.files.has(destination)) {
        cb(sftpStatusError('Failure', 4));
        return;
      }
      this.files.delete(source);
      this.files.add(destination);
      cb();
    });
  }

  unlink(path: string, cb: (err?: Error) => void): void {
    this.unlinkCalls.push(path);
    queueMicrotask(() => {
      if (this.failUnlink?.(path)) {
        cb(sftpStatusError('Permission denied', 3));
      } else if (!this.files.delete(path)) {
        cb(sftpStatusError('No such file', 2));
      } else {
        cb();
      }
    });
  }

  end(): void {
    this.endCallCount += 1;
  }
}

/** A fake ssh2 Client. Records connect config and exec/shell calls. */
class FakeClient extends EventEmitter {
  connectConfig: Record<string, unknown> | null = null;
  execCalls: ExecCall[] = [];
  shellCalls: Array<{ opts: Record<string, unknown>; channel: FakeChannel }> = [];
  /** When set, the next connect runs the hostVerifier with this key then proceeds. */
  presentHostKey: Buffer | null = null;
  /** Every FakeSftp session opened via sftp() (D2: one per call). */
  sftpInstances: FakeSftp[] = [];
  /** Data served by the NEXT sftp() session's stat/createReadStream. Consumed
   *  (not reset) across calls within a test unless overwritten, so a test that
   *  issues several reads sets it before each call it cares about. */
  nextSftpData: Buffer = Buffer.alloc(0);
  /** One-shot: the next sftp() session's stat() reports the path missing. */
  nextSftpMissing = false;
  /** One-shot: the next sftp() session's createReadStream() fails on read. */
  nextSftpStreamFails = false;
  /** STICKY (not one-shot): when true, EVERY subsequently-opened FakeSftp's
   *  createReadStream() fails on read — not just the next one. Needed because
   *  a readFileBytesOverTransport read opens a stat session first, which would
   *  otherwise consume the one-shot `nextSftpStreamFails` before the stream
   *  session ever opens. Additive: default false preserves every existing
   *  test's behavior (only the one-shot flag applies). */
  allSftpStreamsFail = false;
  /** One-shot: the next sftp() call itself fails to open the SFTP channel. */
  failNextSftpOpen: Error | null = null;
  /** One-shot: the server refuses the next exec channel the way ssh2 reports it. */
  refuseNextExec: { description: string; reason: number } | null = null;

  sftp(cb: (err: Error | undefined, sftp: FakeSftp) => void): void {
    if (this.failNextSftpOpen) {
      const err = this.failNextSftpOpen;
      this.failNextSftpOpen = null;
      queueMicrotask(() => cb(err, undefined as unknown as FakeSftp));
      return;
    }
    const inst = new FakeSftp(
      this.nextSftpData,
      this.nextSftpMissing,
      this.allSftpStreamsFail || this.nextSftpStreamFails,
    );
    this.nextSftpMissing = false;
    this.nextSftpStreamFails = false;
    this.sftpInstances.push(inst);
    queueMicrotask(() => cb(undefined, inst));
  }

  connect(config: Record<string, unknown>): void {
    this.connectConfig = config;
    // Drive host verification if a key is staged, mirroring ssh2's flow.
    const verifier = config['hostVerifier'] as
      | ((key: Buffer, verify: (ok: boolean) => void) => void)
      | undefined;
    queueMicrotask(() => {
      if (verifier && this.presentHostKey) {
        verifier(this.presentHostKey, (ok: boolean) => {
          if (!ok) {
            this.emit('error', new Error('Host key verification failed'));
            return;
          }
          this.emit('ready');
        });
        return;
      }
      this.emit('ready');
    });
  }

  exec(
    command: string,
    optsOrCb: Record<string, unknown> | ((err: Error | undefined, ch: FakeChannel) => void),
    maybeCb?: (err: Error | undefined, ch: FakeChannel) => void,
  ): void {
    const opts = typeof optsOrCb === 'function' ? null : optsOrCb;
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb)!;
    if (this.refuseNextExec) {
      const { description, reason } = this.refuseNextExec;
      this.refuseNextExec = null;
      const err = Object.assign(new Error(`(SSH) Channel open failure: ${description}`), { reason });
      queueMicrotask(() => cb(err, undefined as unknown as FakeChannel));
      return;
    }
    const channel = new FakeChannel();
    this.execCalls.push({ command, opts, channel });
    queueMicrotask(() => cb(undefined, channel));
  }

  shell(
    opts: Record<string, unknown>,
    cb: (err: Error | undefined, ch: FakeChannel) => void,
  ): void {
    const channel = new FakeChannel();
    this.shellCalls.push({ opts, channel });
    queueMicrotask(() => cb(undefined, channel));
  }

  end(): void {
    this.emit('close');
  }

  destroyCalls = 0;

  /** ssh2 destroys the socket; its 'close' follows asynchronously. */
  destroy(): void {
    this.destroyCalls += 1;
    queueMicrotask(() => this.emit('close'));
  }
}

/** An inert stand-in for the TCP socket the transport hands ssh2 (never connects). */
class FakeSocket extends EventEmitter {
  readonly calls: string[] = [];
  destroyed = false;
  setNoDelay(enable = true): this {
    this.calls.push(`setNoDelay:${enable}`);
    return this;
  }
  connect(): this {
    this.calls.push('connect');
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

/**
 * The trust every test transport uses: the app's known-hosts file is a file under
 * the test's own `tmp`, and the user answers yes to a first-use question (each one
 * counted). Never the real profile, never a real dialog.
 */
const firstUseQuestions: string[] = [];
const testTrust = new HostKeyTrust({
  pinnedPath: () => join(tmp, 'app_known_hosts'),
  confirm: async (question) => {
    firstUseQuestions.push(`${question.host}:${question.port}`);
    return true;
  },
  notify: () => undefined,
});

/** Subclass exposing the fake client through the protected createClient() seam. */
class TestTransport extends Ssh2Transport {
  readonly sockets: FakeSocket[] = [];
  constructor(readonly fake: FakeClient = new FakeClient()) {
    super();
  }
  protected override hostKeyTrust(): HostKeyTrust {
    return testTrust;
  }
  protected override createClient(): never {
    return this.fake as never;
  }
  protected override createSocket(): never {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return socket as never;
  }
}

/**
 * The shared host transport (one project's view of a host pool) over a pool whose
 * physical connections are `TestTransport`s on one fake client, so the same suite
 * runs against what `createRemoteTransport()` returns (T6 of the host pool proposal).
 * A fresh pool per instance: nothing is shared between tests.
 */
class SharedTestTransport extends SharedHostTransport {
  constructor(readonly fake: FakeClient = new FakeClient()) {
    super(new HostLinkPool({ createConnection: () => new TestTransport(fake) }));
  }
}

type Subject = RemoteTransport & { readonly fake: FakeClient; realpath(path: string): Promise<string> };

const SUBJECTS: Array<[string, () => Subject]> = [
  ['Ssh2Transport', () => new TestTransport()],
  ['SharedHostTransport over a host pool', () => new SharedTestTransport()],
];

/** Let a transport that hops through the pool reach the fake client. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'host.invalid',
  user: 'deploy',
  port: 2222,
  remotePath: '/srv/repo',
};

/** Encode an SSH `string` field: 4-byte big-endian length prefix + bytes. */
function sshString(buf: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(buf.length, 0);
  return Buffer.concat([header, buf]);
}

/**
 * Generate a fresh ed25519 key and return both its raw SSH wire form (the bytes
 * ssh2 hands the hostVerifier) and the `known_hosts` line form. Built with
 * node:crypto so this test does not import `ssh2` (encapsulation invariant —
 * ssh2 is imported by exactly one file).
 */
function makeKey(): { wire: Buffer; sshLine: string } {
  const { publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  // ed25519 SPKI ends with the 32-byte raw public key.
  const raw = der.subarray(der.length - 32);
  const wire = Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(raw)]);
  const sshLine = `ssh-ed25519 ${wire.toString('base64')}`;
  return { wire, sshLine };
}

/**
 * A real, unencrypted private key in PKCS#1 PEM form (`BEGIN RSA PRIVATE KEY`),
 * which ssh2's `parseKey` accepts. The transport now gates `privateKey` on
 * `parseKey` succeeding (so a passphrase-protected key falls back to the agent),
 * so identity-file fixtures must contain a genuinely parseable key. Generated
 * with node:crypto to honor the single-`ssh2`-import invariant. Generated once —
 * RSA keygen is the slow part.
 */
const USABLE_KEY_PEM: string = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
}).privateKey;

let tmp: string;
let prevAuthSock: string | undefined;
let prevHome: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kh-'));
  firstUseQuestions.length = 0;
  prevAuthSock = process.env.SSH_AUTH_SOCK;
  prevHome = process.env.HOME;
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  if (prevAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
  else process.env.SSH_AUTH_SOCK = prevAuthSock;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
});

/**
 * Point `~/.ssh/config` at a fixture under `tmp` (via HOME) so the transport's
 * `resolveSshConfig(spec.host)` reads our alias block. Returns the home dir.
 */
function writeSshConfig(contents: string): string {
  const home = join(tmp, 'home');
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh', 'config'), contents);
  process.env.HOME = home;
  return home;
}

/** A hostKeyPolicy that points at an empty known_hosts: every host is unknown, so the user is asked. */
function tofuPolicy() {
  const path = join(tmp, 'known_hosts_empty');
  writeFileSync(path, '');
  return { knownHostsPath: path, tofu: true };
}

describe.each(SUBJECTS)('%s', (_name, make) => {
  describe('RemoteTransport conformance (ssh2 stubbed via createClient)', () => {
    it('connect builds config with privateKey when identityPath is set (FR7)', async () => {
      delete process.env.SSH_AUTH_SOCK; // assert the pure-privateKey path (no co-fallback)
      const keyPath = join(tmp, 'id');
      writeFileSync(keyPath, USABLE_KEY_PEM);
      const t = make();
      await t.connect({ ...SPEC, identityPath: keyPath }, { hostKeyPolicy: tofuPolicy() });
      expect(t.fake.connectConfig?.['username']).toBe('deploy');
      expect(t.fake.connectConfig?.['port']).toBe(2222);
      expect(Buffer.isBuffer(t.fake.connectConfig?.['privateKey'])).toBe(true);
      expect(t.fake.connectConfig?.['agent']).toBeUndefined();
    });

    it('connect offers the agent alongside a usable identity key when both exist (FR7)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const keyPath = join(tmp, 'id_both');
      writeFileSync(keyPath, USABLE_KEY_PEM);
      const t = make();
      await t.connect({ ...SPEC, identityPath: keyPath }, { hostKeyPolicy: tofuPolicy() });
      expect(Buffer.isBuffer(t.fake.connectConfig?.['privateKey'])).toBe(true);
      expect(t.fake.connectConfig?.['agent']).toBe('/tmp/agent.sock');
    });

    it('connect falls back to the agent when the identity key is unparseable (passphrase-protected)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const keyPath = join(tmp, 'id_encrypted');
      // Not a parseable key (stands in for an encrypted key with no passphrase).
      writeFileSync(keyPath, 'KEY-MATERIAL');
      const t = make();
      await t.connect({ ...SPEC, identityPath: keyPath }, { hostKeyPolicy: tofuPolicy() });
      expect(t.fake.connectConfig?.['privateKey']).toBeUndefined();
      expect(t.fake.connectConfig?.['agent']).toBe('/tmp/agent.sock');
    });

    it('connect errors phase "identity" when the key is unparseable and no agent is available', async () => {
      delete process.env.SSH_AUTH_SOCK;
      const keyPath = join(tmp, 'id_encrypted_noagent');
      writeFileSync(keyPath, 'KEY-MATERIAL');
      const t = make();
      await expect(
        t.connect({ ...SPEC, identityPath: keyPath }, { hostKeyPolicy: tofuPolicy() }),
      ).rejects.toMatchObject({ phase: 'identity' });
      expect(t.state()).toBe('failed');
    });

    it('connect falls back to the agent when no identity is set (FR7)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const t = make();
      await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
      expect(t.fake.connectConfig?.['agent']).toBe('/tmp/agent.sock');
      expect(t.fake.connectConfig?.['privateKey']).toBeUndefined();
    });

    it('connect errors when neither identity nor agent is available (FR7)', async () => {
      delete process.env.SSH_AUTH_SOCK;
      const t = make();
      await expect(t.connect(SPEC, { hostKeyPolicy: tofuPolicy() })).rejects.toMatchObject({
        phase: 'auth',
      });
      expect(t.state()).toBe('failed');
    });

    it('hostVerifier rejects a mismatched known_hosts key with phase "hostkey" (FR8)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const recorded = makeKey();
      const presented = makeKey();
      const khPath = join(tmp, 'known_hosts');
      // Record a DIFFERENT key for this host:port — presenting `presented` must reject.
      writeFileSync(khPath, `[${SPEC.host}]:${SPEC.port} ${recorded.sshLine}\n`);
      const t = make();
      t.fake.presentHostKey = presented.wire;
      await expect(
        t.connect(SPEC, { hostKeyPolicy: { knownHostsPath: khPath, tofu: true } }),
      ).rejects.toMatchObject({ phase: 'hostkey' });
      expect(t.state()).toBe('failed');
    });

    it('hostVerifier accepts a matching known_hosts key (FR8)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const recorded = makeKey();
      const khPath = join(tmp, 'known_hosts');
      writeFileSync(khPath, `[${SPEC.host}]:${SPEC.port} ${recorded.sshLine}\n`);
      const t = make();
      t.fake.presentHostKey = recorded.wire;
      await t.connect(SPEC, { hostKeyPolicy: { knownHostsPath: khPath, tofu: false } });
      expect(t.state()).toBe('connected');
    });

    it('an unknown host connects only after the user accepted its key, which is then recorded (FR8)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const t = make();
      const presented = makeKey();
      t.fake.presentHostKey = presented.wire;
      await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
      expect(t.state()).toBe('connected');
      expect(firstUseQuestions).toEqual([`${SPEC.host}:${SPEC.port}`]);
      expect(readFileSync(join(tmp, 'app_known_hosts'), 'utf8')).toContain(
        `[${SPEC.host}]:${SPEC.port} ${presented.sshLine}`,
      );
    });

    it('an unknown host is refused without a question when the policy forbids first use (FR8)', async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      const t = make();
      t.fake.presentHostKey = makeKey().wire;
      const policy = { ...tofuPolicy(), tofu: false };
      await expect(t.connect(SPEC, { hostKeyPolicy: policy })).rejects.toMatchObject({ phase: 'hostkey' });
      expect(t.state()).toBe('failed');
      expect(firstUseQuestions).toEqual([]);
      expect(existsSync(join(tmp, 'app_known_hosts'))).toBe(false);
    });

    describe('connected operations', () => {
      let t: Subject;
      beforeEach(async () => {
        process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
        t = make();
        await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
      });

      it('exec captures stdout/stderr separately and returns the exit code (OQ-3)', async () => {
        const p = t.exec('whoami');
        await settle();
        const call = t.fake.execCalls.at(-1)!;
        call.channel.emit('data', Buffer.from('out-bytes'));
        call.channel.stderr.emit('data', Buffer.from('err-bytes'));
        call.channel.emit('close', 0);
        const res = await p;
        expect(res).toEqual({ stdout: 'out-bytes', stderr: 'err-bytes', code: 0 });
      });

      it('exec never rejects on a non-zero exit (OQ-3)', async () => {
        const p = t.exec('false');
        await settle();
        const call = t.fake.execCalls.at(-1)!;
        call.channel.emit('close', 3);
        await expect(p).resolves.toMatchObject({ code: 3 });
      });

      it('exec returns code null on signal death (OQ-3)', async () => {
        const p = t.exec('killed');
        await settle();
        const call = t.fake.execCalls.at(-1)!;
        call.channel.emit('close', null);
        await expect(p).resolves.toMatchObject({ code: null });
      });

      it('opens no channel with a PTY, and has no member that could', async () => {
        void t.exec('whoami');
        await t.execStream('exec helper');
        await settle();
        expect(t.fake.execCalls).toHaveLength(2);
        for (const call of t.fake.execCalls) expect(call.opts?.['pty']).toBeUndefined();
        expect(t.fake.shellCalls).toEqual([]);
        for (const name of ['openPty', 'openShell']) expect(name in t).toBe(false);
      });

      it('execStream delivers raw >0x7E bytes undecoded (FR4)', async () => {
        const dup = await t.execStream('exec helper');
        const call = t.fake.execCalls.at(-1)!;
        const received: Buffer[] = [];
        dup.stdout.on('data', (b: Buffer) => received.push(b));
        const powerline = Buffer.from([0xe2, 0x96, 0x88]); // U+2588 full block
        call.channel.emit('data', powerline);
        await Promise.resolve();
        expect(Buffer.concat(received).equals(powerline)).toBe(true);
      });

      it('execStream exposes stderr and delivers its raw bytes undecoded', async () => {
        const dup = await t.execStream('exec helper');
        const call = t.fake.execCalls.at(-1)!;
        const received: Buffer[] = [];
        dup.stderr.on('data', (b: Buffer) => received.push(b));
        const err = Buffer.from([0xe2, 0x96, 0x88]); // raw bytes on stderr
        call.channel.stderr.emit('data', err);
        await Promise.resolve();
        expect(Buffer.concat(received).equals(err)).toBe(true);
      });

      it('replaces an executable through a unique temporary path and OpenSSH atomic rename', async () => {
        const session = await t.beginProvision();
        const sftp = t.fake.sftpInstances.at(-1)!;

        await session.replaceExecutable('/local/cockpit-mux', './.agent-cockpit/cockpit-mux', 0o755);

        expect(sftp.fastPutCalls).toHaveLength(1);
        expect(sftp.fastPutCalls[0]!.localPath).toBe('/local/cockpit-mux');
        expect(sftp.fastPutCalls[0]!.remotePath).toMatch(
          /^\.\/\.agent-cockpit\/cockpit-mux\.incoming-/,
        );
        expect(sftp.chmodCalls).toEqual([{ path: sftp.fastPutCalls[0]!.remotePath, mode: 0o755 }]);
        expect(sftp.renameCalls).toEqual([
          { source: sftp.fastPutCalls[0]!.remotePath, destination: './.agent-cockpit/cockpit-mux' },
        ]);
      });

      describe('replaceExecutable failure and fallback handling', () => {
        const DEST = './.agent-cockpit/helper-0.1.0-abc123def456-linux-amd64';

        async function sftpSession(): Promise<{
          session: Awaited<ReturnType<Subject['beginProvision']>>;
          sftp: FakeSftp;
        }> {
          const session = await t.beginProvision();
          return { session, sftp: t.fake.sftpInstances.at(-1)! };
        }

        it('leaves exactly the destination behind on success', async () => {
          const { session, sftp } = await sftpSession();
          sftp.files.add(DEST); // the previous build

          await session.replaceExecutable('/local/helper', DEST, 0o755);

          expect([...sftp.files]).toEqual([DEST]);
          expect(sftp.unlinkCalls).toEqual([]);
          expect(sftp.plainRenameCalls).toEqual([]);
        });

        it('removes the temporary when the upload fails, and surfaces the upload error', async () => {
          const { session, sftp } = await sftpSession();
          sftp.failFastPut = true;

          await expect(session.replaceExecutable('/local/helper', DEST, 0o755)).rejects.toThrow(
            /upload failed/,
          );

          expect(sftp.unlinkCalls).toEqual([sftp.fastPutCalls[0]!.remotePath]);
          expect([...sftp.files]).toEqual([]);
          expect(sftp.renameCalls).toEqual([]);
        });

        it('removes the temporary when chmod fails', async () => {
          const { session, sftp } = await sftpSession();
          sftp.failChmod = true;

          await expect(session.replaceExecutable('/local/helper', DEST, 0o755)).rejects.toThrow(
            /chmod failed/,
          );

          expect([...sftp.files]).toEqual([]);
          expect(sftp.renameCalls).toEqual([]);
        });

        it('removes the temporary when the atomic rename fails for a real reason, keeps the old destination, and does not fall back', async () => {
          const { session, sftp } = await sftpSession();
          sftp.files.add(DEST);
          sftp.posixRename = 'fails';

          await expect(session.replaceExecutable('/local/helper', DEST, 0o755)).rejects.toThrow(
            /atomic rename failed/,
          );

          expect([...sftp.files]).toEqual([DEST]);
          expect(sftp.plainRenameCalls).toEqual([]);
          expect(sftp.unlinkCalls).toEqual([sftp.fastPutCalls[0]!.remotePath]);
        });

        it('never lets a failing cleanup replace the original error', async () => {
          const { session, sftp } = await sftpSession();
          sftp.failFastPut = true;
          sftp.failUnlink = () => true;

          await expect(session.replaceExecutable('/local/helper', DEST, 0o755)).rejects.toThrow(
            /upload failed/,
          );
        });

        it('falls back to remove-then-rename when the server did not advertise posix-rename', async () => {
          const { session, sftp } = await sftpSession();
          sftp.files.add(DEST); // a plain SFTP v3 rename would refuse this
          sftp.posixRename = 'not-advertised';

          await session.replaceExecutable('/local/helper', DEST, 0o755);

          const temporary = sftp.fastPutCalls[0]!.remotePath;
          expect(sftp.unlinkCalls).toEqual([DEST]);
          expect(sftp.plainRenameCalls).toEqual([{ source: temporary, destination: DEST }]);
          expect([...sftp.files]).toEqual([DEST]);
        });

        it('falls back when the server answers the extension with OP_UNSUPPORTED', async () => {
          const { session, sftp } = await sftpSession();
          sftp.files.add(DEST);
          sftp.posixRename = 'op-unsupported';

          await session.replaceExecutable('/local/helper', DEST, 0o755);

          expect(sftp.plainRenameCalls).toHaveLength(1);
          expect([...sftp.files]).toEqual([DEST]);
        });

        it('fallback treats an absent destination (the first upload) as success', async () => {
          const { session, sftp } = await sftpSession();
          sftp.posixRename = 'not-advertised';

          await session.replaceExecutable('/local/helper', DEST, 0o755);

          expect(sftp.unlinkCalls).toEqual([DEST]); // tried, "no such file", ignored
          expect([...sftp.files]).toEqual([DEST]);
        });

        it('fallback removes the temporary when the final rename fails', async () => {
          const { session, sftp } = await sftpSession();
          sftp.posixRename = 'not-advertised';
          sftp.failPlainRename = true;

          await expect(session.replaceExecutable('/local/helper', DEST, 0o755)).rejects.toThrow(
            /rename failed/,
          );

          expect([...sftp.files]).toEqual([]);
        });

        it('fallback removes the temporary when the destination cannot be removed', async () => {
          const { session, sftp } = await sftpSession();
          sftp.files.add(DEST);
          sftp.posixRename = 'not-advertised';
          sftp.failUnlink = (path) => path === DEST;

          await expect(session.replaceExecutable('/local/helper', DEST, 0o755)).rejects.toThrow(
            /failed to remove/,
          );

          // The destination was never touched and the rename never attempted; the temporary
          // is gone.
          expect(sftp.plainRenameCalls).toEqual([]);
          expect([...sftp.files]).toEqual([DEST]);
        });
      });
    });

    it('exec rejects when not connected (OQ-3)', async () => {
      const t = make();
      await expect(t.exec('true')).rejects.toBeInstanceOf(RemoteTransportError);
    });

    describe('~/.ssh/config alias resolution (f2ng)', () => {
      /** Spec whose host is a config alias and whose user/port are defaults. */
      const ALIAS_SPEC: RemoteConnectionSpec = {
        kind: 'remote',
        host: 'prod',
        user: '',
        port: 22,
        remotePath: '/srv/repo',
      };

      it('resolves HostName/Port/User/IdentityFile from an alias block (FR1/FR2)', async () => {
        const home = writeSshConfig(
          [
            'Host prod',
            '  HostName 10.0.0.5',
            '  Port 2200',
            '  User deploy',
            `  IdentityFile ${join(tmp, 'id_prod')}`,
          ].join('\n'),
        );
        writeFileSync(join(tmp, 'id_prod'), USABLE_KEY_PEM);
        const khPath = join(home, '.ssh', 'known_hosts');
        writeFileSync(khPath, '');
        const t = make();
        t.fake.presentHostKey = makeKey().wire;
        await t.connect(ALIAS_SPEC, { hostKeyPolicy: { knownHostsPath: khPath, tofu: true } });
        expect(t.fake.connectConfig?.['host']).toBe('10.0.0.5');
        expect(t.fake.connectConfig?.['port']).toBe(2200);
        expect(t.fake.connectConfig?.['username']).toBe('deploy');
        expect(Buffer.isBuffer(t.fake.connectConfig?.['privateKey'])).toBe(true);
      });

      it('host-key lookup uses the RESOLVED HostName, not the alias (FR3)', async () => {
        const home = writeSshConfig(['Host prod', '  HostName 10.0.0.5'].join('\n'));
        const recorded = makeKey();
        const khPath = join(home, '.ssh', 'known_hosts');
        // Record the key under the RESOLVED host token (default port → plain host).
        writeFileSync(khPath, `10.0.0.5 ${recorded.sshLine}\n`);
        process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
        const t = make();
        t.fake.presentHostKey = recorded.wire;
        // tofu:false → only a known_hosts match (keyed by resolved host) accepts.
        await t.connect(ALIAS_SPEC, { hostKeyPolicy: { knownHostsPath: khPath, tofu: false } });
        expect(t.state()).toBe('connected');
      });

      it('spec-explicit user/port/identity take precedence over config (FR2/OQ-1)', async () => {
        writeSshConfig(
          ['Host host.invalid', '  HostName 10.0.0.9', '  Port 2200', '  User configuser'].join('\n'),
        );
        const keyPath = join(tmp, 'spec_id');
        writeFileSync(keyPath, USABLE_KEY_PEM);
        const khPath = join(tmp, 'kh');
        writeFileSync(khPath, '');
        const t = make();
        t.fake.presentHostKey = makeKey().wire;
        // SPEC has user 'deploy', port 2222 (non-default), explicit identityPath.
        await t.connect(
          { ...SPEC, identityPath: keyPath },
          { hostKeyPolicy: { knownHostsPath: khPath, tofu: true } },
        );
        expect(t.fake.connectConfig?.['host']).toBe('10.0.0.9'); // HostName always wins
        expect(t.fake.connectConfig?.['port']).toBe(2222); // spec non-default port kept
        expect(t.fake.connectConfig?.['username']).toBe('deploy'); // spec user kept
        expect(Buffer.isBuffer(t.fake.connectConfig?.['privateKey'])).toBe(true);
      });

      it('a plain host with no matching alias is unchanged (FR4)', async () => {
        writeSshConfig(['Host other', '  HostName 10.0.0.5'].join('\n'));
        process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
        const khPath = join(tmp, 'kh');
        writeFileSync(khPath, '');
        const t = make();
        t.fake.presentHostKey = makeKey().wire;
        await t.connect(SPEC, { hostKeyPolicy: { knownHostsPath: khPath, tofu: true } });
        expect(t.fake.connectConfig?.['host']).toBe('host.invalid');
        expect(t.fake.connectConfig?.['port']).toBe(2222);
        expect(t.fake.connectConfig?.['username']).toBe('deploy');
      });
    });
  });

  /**
   * SFTP read primitive (Download capability, br ynz8.1): `stat` and
   * `createReadStream` over the fake sftp() seam added to FakeClient above.
   * Asserts: whole-file read and INCLUSIVE {start,end} ranged reads return
   * exact byte windows (including raw bytes > 0x7E, per the raw-byte
   * invariant); a stream read error propagates to the consumer; the SFTP
   * channel is opened fresh per call and released exactly once (D2), including
   * on an errored read and an early consumer destroy(); stat maps
   * size/isDir/mtime (seconds -> ISO) and resolves exists:false for a missing
   * path rather than rejecting; both reject with RemoteTransportError when the
   * SFTP channel cannot be opened, and when not connected at all.
   */
  describe('SFTP read primitive (stat + createReadStream) — Download capability', () => {
    // 'hello-' (6 bytes) + a 3-byte >0x7E powerline sequence + '-world'.
    const SAMPLE = Buffer.concat([
      Buffer.from('hello-'),
      Buffer.from([0xe2, 0x96, 0x88]), // U+2588 full block
      Buffer.from('-world'),
    ]);

    function collect(stream: Readable): Promise<Buffer> {
      return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        stream.on('data', (c: Buffer) => chunks.push(c));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
      });
    }

    let t: Subject;
    beforeEach(async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      t = make();
      await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    });

    it('createReadStream returns the whole file, including raw bytes > 0x7E undecoded', async () => {
      t.fake.nextSftpData = SAMPLE;
      const stream = await t.createReadStream('/srv/repo/file.bin');
      const got = await collect(stream);
      expect(got.equals(SAMPLE)).toBe(true);
    });

    it('createReadStream honors an inclusive {start,end} range', async () => {
      t.fake.nextSftpData = SAMPLE;
      // Bytes 6..8 are the 3-byte powerline sequence; end is INCLUSIVE.
      const stream = await t.createReadStream('/srv/repo/file.bin', { start: 6, end: 8 });
      const got = await collect(stream);
      expect(got.equals(SAMPLE.subarray(6, 9))).toBe(true);
    });

    it('propagates a stream read error to the consumer (never swallowed)', async () => {
      t.fake.nextSftpData = SAMPLE;
      t.fake.nextSftpStreamFails = true;
      const stream = await t.createReadStream('/srv/repo/file.bin');
      await expect(collect(stream)).rejects.toThrow(/simulated/);
    });

    it('ends the SFTP channel exactly once per read, including on error and an early destroy (D2)', async () => {
      // Two ordinary sequential reads -> two fresh FakeSftp sessions, one end() each.
      t.fake.nextSftpData = SAMPLE;
      await collect(await t.createReadStream('/f1'));
      t.fake.nextSftpData = SAMPLE;
      await collect(await t.createReadStream('/f2'));
      expect(t.fake.sftpInstances).toHaveLength(2);
      expect(t.fake.sftpInstances.map((s) => s.endCallCount)).toEqual([1, 1]);

      // An errored read still ends its channel exactly once.
      t.fake.nextSftpData = SAMPLE;
      t.fake.nextSftpStreamFails = true;
      const errored = await t.createReadStream('/f3');
      await expect(collect(errored)).rejects.toThrow();
      expect(t.fake.sftpInstances).toHaveLength(3);
      expect(t.fake.sftpInstances[2]!.endCallCount).toBe(1);

      // An early destroy() (consumer abort, no error passed) still ends its
      // channel exactly once, via 'close' rather than 'error'.
      t.fake.nextSftpData = SAMPLE;
      const aborted = await t.createReadStream('/f4');
      aborted.destroy();
      await new Promise((r) => setTimeout(r, 10));
      expect(t.fake.sftpInstances).toHaveLength(4);
      expect(t.fake.sftpInstances[3]!.endCallCount).toBe(1);
    });

    it('stat maps size/isDir/mtime (seconds -> ISO) for an existing path, ending its channel', async () => {
      t.fake.nextSftpData = SAMPLE;
      const st = await t.stat('/srv/repo/file.bin');
      expect(st).toEqual({
        exists: true,
        size: SAMPLE.length,
        isDir: false,
        mtime: new Date(1_700_000_000 * 1000).toISOString(),
        isFile: true,
      });
      expect(t.fake.sftpInstances).toHaveLength(1);
      expect(t.fake.sftpInstances[0]!.endCallCount).toBe(1);
    });

    it('stat resolves exists:false for a missing path rather than rejecting', async () => {
      t.fake.nextSftpMissing = true;
      const st = await t.stat('/srv/repo/nope.bin');
      expect(st).toEqual({ exists: false, size: 0, isDir: false, mtime: null });
    });

    it('resolves the canonical path through SFTP and closes the channel on success and failure', async () => {
      await expect(t.realpath('/srv/link/image.png')).resolves.toBe('/srv/checkout/image.png');
      t.fake.nextSftpMissing = true;
      await expect(t.realpath('/srv/link/missing.png')).rejects.toThrow('no such file');
      expect(t.fake.sftpInstances.map((sftp) => sftp.endCallCount)).toEqual([1, 1]);
    });

    it('stat and createReadStream both reject with RemoteTransportError when the SFTP channel cannot be opened', async () => {
      t.fake.failNextSftpOpen = new Error('channel open refused');
      await expect(t.stat('/srv/repo/file.bin')).rejects.toBeInstanceOf(RemoteTransportError);
      t.fake.failNextSftpOpen = new Error('channel open refused');
      await expect(t.createReadStream('/srv/repo/file.bin')).rejects.toBeInstanceOf(
        RemoteTransportError,
      );
    });

    it('stat and createReadStream both reject with RemoteTransportError when not connected', async () => {
      const disconnected = make();
      await expect(disconnected.stat('/x')).rejects.toBeInstanceOf(RemoteTransportError);
      await expect(disconnected.createReadStream('/x')).rejects.toBeInstanceOf(RemoteTransportError);
    });
  });

  /**
   * readFileBytesOverTransport (bounded binary-preview read primitive, br
   * ynz8-sx0i.1): the remote byte source behind `WorkspaceProvider.readFileBytes`.
   * Reuses the same TestTransport/FakeClient/FakeSftp harness and connected
   * transport as the SFTP primitive suite above — RemoteProvider itself has no
   * transport-injection seam, so the exported helper is exercised directly
   * against a connected TestTransport (which satisfies `Pick<RemoteTransport,
   * 'stat' | 'createReadStream'>` structurally) rather than through a
   * RemoteProvider instance.
   */
  describe('readFileBytesOverTransport (bounded byte preview over SFTP)', () => {
    // 'hello-' (6 bytes) + a 3-byte >0x7E powerline sequence + '-world'.
    const SAMPLE = Buffer.concat([
      Buffer.from('hello-'),
      Buffer.from([0xe2, 0x96, 0x88]), // U+2588 full block
      Buffer.from('-world'),
    ]);

    let t: Subject;
    beforeEach(async () => {
      process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
      t = make();
      await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    });

    it('reads bytes undecoded and returns a correct base64 round-trip, with sizeBytes and reason null', async () => {
      t.fake.nextSftpData = SAMPLE;
      const res = await readFileBytesOverTransport(t, '/srv/repo/file.bin');
      expect(res.reason).toBeNull();
      expect(res.exists).toBe(true);
      expect(res.sizeBytes).toBe(SAMPLE.length);
      expect(Buffer.from(res.bytesBase64!, 'base64').equals(SAMPLE)).toBe(true);
    });

    it('requests no range from the SFTP stream (whole-file read only)', async () => {
      t.fake.nextSftpData = SAMPLE;
      await readFileBytesOverTransport(t, '/srv/repo/file.bin');
      // Index 0 is the stat() session; index 1 is the createReadStream() session.
      expect(t.fake.sftpInstances).toHaveLength(2);
      const streamSession = t.fake.sftpInstances[1]!;
      expect(streamSession.lastReadStreamOpts?.start).toBeUndefined();
      expect(streamSession.lastReadStreamOpts?.end).toBeUndefined();
    });

    it('rejects when the SFTP read stream errors (never resolves silent empty bytes)', async () => {
      t.fake.nextSftpData = SAMPLE;
      // Sticky, not one-shot: the one-shot flag would be consumed by the stat
      // session's own sftp() call before the stream session ever opens.
      t.fake.allSftpStreamsFail = true;
      await expect(readFileBytesOverTransport(t, '/srv/repo/file.bin')).rejects.toThrow();
    });

    it('opens exactly two SFTP sessions for a successful read and ends each exactly once', async () => {
      t.fake.nextSftpData = SAMPLE;
      await readFileBytesOverTransport(t, '/srv/repo/file.bin');
      expect(t.fake.sftpInstances).toHaveLength(2);
      expect(t.fake.sftpInstances.map((s) => s.endCallCount)).toEqual([1, 1]);
    });

    it('still ends the stream session exactly once when the read errors', async () => {
      t.fake.nextSftpData = SAMPLE;
      t.fake.allSftpStreamsFail = true;
      await expect(readFileBytesOverTransport(t, '/srv/repo/file.bin')).rejects.toThrow();
      expect(t.fake.sftpInstances).toHaveLength(2);
      expect(t.fake.sftpInstances[1]!.endCallCount).toBe(1);
    });

    it('short-circuits on a missing path: reason "missing", only the stat session is opened', async () => {
      t.fake.nextSftpMissing = true;
      const res = await readFileBytesOverTransport(t, '/srv/repo/nope.bin');
      expect(res).toEqual({ bytesBase64: null, sizeBytes: 0, exists: false, reason: 'missing' });
      expect(t.fake.sftpInstances).toHaveLength(1);
    });

    it('refuses an over-cap file without ever opening a stream (refuse, not truncate)', async () => {
      t.fake.nextSftpData = Buffer.alloc(FILE_BYTES_CAP + 1);
      const res = await readFileBytesOverTransport(t, '/srv/repo/big.bin');
      expect(res).toEqual({
        bytesBase64: null,
        sizeBytes: FILE_BYTES_CAP + 1,
        exists: true,
        reason: 'too-large',
      });
      // Refused before any stream session was opened — only the stat session.
      expect(t.fake.sftpInstances).toHaveLength(1);
    });
  });
});

describe('Ssh2Transport under the host pool', () => {
  beforeEach(() => {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  });

  it('maps a keepalive option to ssh2 and sets none without it', async () => {
    const plain = new TestTransport();
    await plain.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    expect(plain.fake.connectConfig?.['keepaliveInterval']).toBeUndefined();
    expect(plain.fake.connectConfig?.['keepaliveCountMax']).toBeUndefined();

    const kept = new TestTransport();
    await kept.connect(SPEC, { hostKeyPolicy: tofuPolicy(), keepalive: { intervalMs: 1_234, countMax: 5 } });
    expect(kept.fake.connectConfig?.['keepaliveInterval']).toBe(1_234);
    expect(kept.fake.connectConfig?.['keepaliveCountMax']).toBe(5);
  });

  it('every connection the pool opens carries the pool keepalive', async () => {
    const shared = new SharedTestTransport();
    await shared.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    expect(shared.fake.connectConfig?.['keepaliveInterval']).toBe(SSH_KEEPALIVE.intervalMs);
    expect(shared.fake.connectConfig?.['keepaliveCountMax']).toBe(SSH_KEEPALIVE.countMax);
  });

  it('destroy() drops the socket at once, without the graceful end, and reports disconnected', async () => {
    const t = new TestTransport();
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    let ended = 0;
    const end = t.fake.end.bind(t.fake);
    t.fake.end = () => {
      ended += 1;
      end();
    };
    t.destroy();
    expect(t.fake.destroyCalls).toBe(1);
    expect(ended).toBe(0);
    expect(t.state()).toBe('disconnected');
    expect(() => t.destroy()).not.toThrow();
  });

  it('an error after ready (keepalive timeout, socket reset) does not throw; the connection is destroyed and its close moves the state', async () => {
    const t = new TestTransport();
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    const err = Object.assign(new Error('Keepalive timeout'), { level: 'client-timeout' });
    expect(() => t.fake.emit('error', err)).not.toThrow();
    expect(t.fake.destroyCalls).toBe(1);
    expect(t.state()).toBe('connected');
    await settle();
    expect(t.state()).toBe('disconnected');
  });

  it('a refused channel open rejects with ChannelOpenRefusedError carrying the reason; the connection stays up', async () => {
    const t = new TestTransport();
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    t.fake.refuseNextExec = { description: 'open failed', reason: 2 };
    const refused = t.execStream('exec helper');
    await expect(refused).rejects.toBeInstanceOf(ChannelOpenRefusedError);
    await expect(refused).rejects.toMatchObject({ reason: 2, phase: 'connect' });
    expect(t.state()).toBe('connected');
  });

  it('the shared transport retries a refused open on another pooled connection', async () => {
    const fake = new FakeClient();
    const wires: TestTransport[] = [];
    const pool = new HostLinkPool({
      createConnection: () => {
        const wire = new TestTransport(wires.length === 0 ? fake : new FakeClient());
        wires.push(wire);
        return wire;
      },
    });
    const t = new SharedHostTransport(pool);
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    fake.refuseNextExec = { description: 'open failed', reason: 2 };
    await expect(t.execStream('exec helper')).resolves.toBeDefined();
    expect(wires).toHaveLength(2);
    expect(wires[1]!.fake.execCalls.map((c) => c.command)).toEqual(['exec helper']);
    expect(t.state()).toBe('connected');

    // The aftermath of one refusal: the budget is not lowered to 1 for the rest of the
    // run. The refused connection is full; further opens share the second one.
    const link = pool.linkFor(SPEC, { hostKeyPolicy: tofuPolicy() });
    expect(link.budget()).toBe(LONG_LIVED_CHANNEL_BUDGET);
    await t.execStream('exec mux bridge');
    await t.execStream('exec another');
    expect(wires).toHaveLength(2);
    expect(wires[1]!.fake.execCalls.map((c) => c.command)).toEqual([
      'exec helper',
      'exec mux bridge',
      'exec another',
    ]);
    expect(fake.execCalls).toHaveLength(0);
  });
});

describe('Ssh2Transport TCP no-delay (Nagle off)', () => {
  beforeEach(() => {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  });

  it('hands ssh2 its own socket, with no-delay set before the socket connects', async () => {
    const t = new TestTransport();
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    expect(t.sockets).toHaveLength(1);
    expect(t.fake.connectConfig?.['sock']).toBe(t.sockets[0]);
    expect(t.sockets[0]!.calls).toEqual(['setNoDelay:true', 'connect']);
  });

  it('destroys the socket when the connect fails', async () => {
    const t = new TestTransport();
    const { wire } = makeKey();
    const khPath = join(tmp, 'known_hosts_other');
    writeFileSync(khPath, `[host.invalid]:2222 ${makeKey().sshLine}\n`);
    t.fake.presentHostKey = wire;
    await expect(t.connect(SPEC, { hostKeyPolicy: { knownHostsPath: khPath, tofu: true } })).rejects.toThrow();
    expect(t.sockets[0]!.destroyed).toBe(true);
  });

  it('a real ssh2 client over a real socket: no-delay is set before the first byte is written', async () => {
    const server = createServer();
    const received = new Promise<Buffer>((resolve) => {
      server.once('connection', (peer) => {
        peer.once('data', (chunk: Buffer) => {
          resolve(chunk);
          peer.destroy();
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const log: string[] = [];
    class RealSocketTransport extends Ssh2Transport {
      protected override createSocket(): Socket {
        const sock = new Socket();
        const setNoDelay = sock.setNoDelay.bind(sock);
        sock.setNoDelay = (enable?: boolean) => {
          log.push(`setNoDelay:${enable}`);
          return setNoDelay(enable);
        };
        const connect = sock.connect.bind(sock) as (...args: unknown[]) => Socket;
        sock.connect = ((...args: unknown[]) => {
          log.push('connect');
          const connected = connect(...args);
          // Wrapped only now: net's connect() resets an instance `write`.
          const write = sock.write.bind(sock) as (...writeArgs: unknown[]) => boolean;
          sock.write = ((...writeArgs: unknown[]) => {
            log.push('write');
            return write(...writeArgs);
          }) as Socket['write'];
          return connected;
        }) as Socket['connect'];
        return sock;
      }
    }
    try {
      const t = new RealSocketTransport();
      const connecting = t.connect(
        { ...SPEC, host: '127.0.0.1', port },
        { hostKeyPolicy: tofuPolicy(), readyTimeoutMs: 5_000 },
      );
      // ssh2 really talked over the socket we handed it.
      expect((await received).toString('latin1')).toMatch(/^SSH-2\.0-/);
      await expect(connecting).rejects.toBeInstanceOf(RemoteTransportError);
      expect(log[0]).toBe('setNoDelay:true');
      expect(log.indexOf('setNoDelay:true')).toBeLessThan(log.indexOf('connect'));
      expect(log.indexOf('connect')).toBeLessThan(log.indexOf('write'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10_000);
});

describe('closing a channel whose connection is already gone', () => {
  beforeEach(() => {
    process.env.SSH_AUTH_SOCK = '/tmp/agent.sock';
  });

  /** What ssh2 does when a channel is closed after its zlib protocol was torn down. */
  const deadClose = (): never => {
    throw new Error('Invalid Zlib instance');
  };

  it('Ssh2Transport: a stream close does not throw when ssh2 throws on the dead protocol', async () => {
    const t = new TestTransport();
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    const streamP = t.execStream('exec helper');
    await settle();
    const stream = await streamP;
    t.fake.execCalls[0]!.channel.close = deadClose;
    expect(() => stream.close?.()).not.toThrow();
  });

  it('Ssh2Transport: an exec timeout still resolves when the close throws', async () => {
    const t = new TestTransport();
    await t.connect(SPEC, { hostKeyPolicy: tofuPolicy() });
    const execP = t.exec('sleep 9', { timeoutMs: 5 });
    await settle();
    t.fake.execCalls[0]!.channel.close = deadClose;
    await expect(execP).resolves.toMatchObject({ code: null });
  });

  /** A stream that never closes by itself and whose forced close throws, as on a dead protocol. */
  const throwingStream = (): DuplexChannel => {
    const stdout = new Readable({ read: () => undefined });
    return {
      stdin: new Writable({ write: (_chunk, _encoding, done) => done() }),
      stdout,
      stderr: new Readable({ read: () => undefined }),
      close: deadClose,
    };
  };

  it('SharedHostTransport: a connection loss with open streams neither rejects nor skips a slot release', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const slots: Array<{ release: ReturnType<typeof vi.fn> }> = [];
      const streams: DuplexChannel[] = [];
      const link = {
        acquire: async () => undefined,
        release: vi.fn(),
        openChannel: async () => {
          const slot = { release: vi.fn() };
          slots.push(slot);
          const value = throwingStream();
          streams.push(value);
          return { value, slot };
        },
      };
      const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
      await t.connect(SPEC);
      await t.execStream('exec helper');
      await t.execStream('exec mux bridge');

      t.connectionLost();
      // Past the grace period every stream is force-closed, and that close throws.
      await vi.advanceTimersByTimeAsync(2_000);

      expect(unhandled).toEqual([]);
      expect(t.state()).toBe('disconnected');
      expect(link.release).toHaveBeenCalledTimes(1);
      // The channels of the dead connection close; each slot is released once.
      for (const stream of streams) stream.stdout.destroy();
      await vi.advanceTimersByTimeAsync(0);
      expect(slots.map((s) => s.release.mock.calls.length)).toEqual([1, 1]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it("SharedHostTransport: a connection loss reports disconnected before it closes the consumer's other channels", async () => {
    const seen: string[] = [];
    const link = {
      acquire: async () => undefined,
      release: vi.fn(),
      openChannel: async () => ({ value: stream, slot: { release: vi.fn() } }),
    };
    const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
    // What a channel owner (the mux bridge) observes at the moment its channel is closed for the loss.
    const stream: DuplexChannel = {
      ...throwingStream(),
      stdin: Object.assign(new Writable({ write: (_chunk, _encoding, done) => done() }), {
        end: () => void seen.push(t.state()),
      }) as unknown as Writable,
    };
    await t.connect(SPEC);
    await t.execStream('exec mux bridge');
    expect(t.state()).toBe('connected');

    t.connectionLost();

    expect(seen).toEqual(['disconnected']);
  });

  it('SharedHostTransport: a state handler that throws on the loss keeps nothing from the handlers after it, the channels or the link', async () => {
    const stdin = new Writable({ write: (_chunk, _encoding, done) => done() });
    const stream: DuplexChannel = { ...throwingStream(), stdin };
    const link = {
      acquire: async () => undefined,
      release: vi.fn(),
      openChannel: async () => ({ value: stream, slot: { release: vi.fn() } }),
    };
    const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
    // A status owner that fails as it handles the loss (it closed a dead channel, which threw).
    t.onStateChange((state) => {
      if (state === 'disconnected') throw new Error('Invalid Zlib instance');
    });
    const after: string[] = [];
    t.onStateChange((state) => after.push(state));
    await t.connect(SPEC);
    await t.execStream('exec helper');

    expect(() => t.connectionLost()).not.toThrow();

    expect(after).toEqual(['connecting', 'connected', 'disconnected']);
    expect(t.state()).toBe('disconnected');
    expect(stdin.writableEnded).toBe(true);
    expect(link.release).toHaveBeenCalledTimes(1);
  });

  /** A byte read whose stream throws from destroy(), as a channel op on a dead protocol does. */
  const throwingRead = (): Readable =>
    Object.assign(new Readable({ read: () => undefined }), {
      destroy: (): never => {
        throw new Error('Invalid Zlib instance');
      },
    });

  it('SharedHostTransport: a loss with a read whose close throws rejects nothing, and still closes the other channels', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const stdin = new Writable({ write: (_chunk, _encoding, done) => done() });
      const values: unknown[] = [throwingRead(), { ...throwingStream(), stdin }];
      const link = {
        acquire: async () => undefined,
        release: vi.fn(),
        openChannel: async () => ({ value: values.shift(), slot: { release: vi.fn() } }),
      };
      const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
      await t.connect(SPEC);
      await t.createReadStream('/srv/a/blob.bin');
      await t.execStream('exec helper');

      t.connectionLost();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
      expect(t.state()).toBe('disconnected');
      expect(stdin.writableEnded).toBe(true);
      expect(link.release).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('SharedHostTransport: disconnect with a read whose close throws still resolves, reports disconnected and releases the link', async () => {
    const link = {
      acquire: async () => undefined,
      release: vi.fn(),
      openChannel: async () => ({ value: throwingRead(), slot: { release: vi.fn() } }),
    };
    const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
    await t.connect(SPEC);
    await t.createReadStream('/srv/a/blob.bin');

    await expect(t.disconnect()).resolves.toBeUndefined();

    expect(t.state()).toBe('disconnected');
    expect(link.release).toHaveBeenCalledTimes(1);
  });

  it('SharedHostTransport: a channel the link hands over after the disconnect is closed and its slot released, never handed out', async () => {
    const slot = { release: vi.fn() };
    const stream = throwingStream();
    let handOver!: () => void;
    const link = {
      acquire: async () => undefined,
      release: vi.fn(),
      // A link that answers late whatever the abort signal says.
      openChannel: () =>
        new Promise((resolve) => {
          handOver = () => resolve({ value: stream, slot });
        }),
    };
    const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
    await t.connect(SPEC);
    const pending = t.execStream('exec mux bridge');
    const refused = expect(pending).rejects.toBeInstanceOf(RemoteTransportError);
    await t.disconnect();
    handOver();
    await refused;
    expect(slot.release).toHaveBeenCalledTimes(1);
    expect(stream.stdin.writableEnded).toBe(true);
  });

  it('SharedHostTransport: disconnect with an open stream whose close throws still resolves and releases the link', async () => {
    vi.useFakeTimers();
    try {
      const slot = { release: vi.fn() };
      const link = {
        acquire: async () => undefined,
        release: vi.fn(),
        openChannel: async () => ({ value: throwingStream(), slot }),
      };
      const t = new SharedHostTransport({ linkFor: () => link } as unknown as HostLinkPool);
      await t.connect(SPEC);
      await t.execStream('exec helper');
      const disconnecting = t.disconnect();
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(disconnecting).resolves.toBeUndefined();
      expect(link.release).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the transport has no PTY channel', () => {
  it.each(['transportTypes.ts', 'transport.ts', 'sharedTransport.ts', 'transportFactory.ts', 'fakeHostWire.ts'])(
    '%s neither declares nor requests one',
    (file) => {
      const source = readFileSync(join(__dirname, file), 'utf8');
      expect(source).not.toMatch(/openPty|openShell|PtyChannel|\bpty\s*:|\.shell\(|setWindow/);
    },
  );
});

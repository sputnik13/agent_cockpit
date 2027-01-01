/**
 * Ssh2Transport — the default `RemoteTransport` implementation, backed by a
 * single ssh2 `Client`. It owns the wire mechanism: connect/auth lifecycle,
 * one-shot and streaming exec, the SFTP file-provisioning session, and the SFTP
 * `stat`/`createReadStream` read primitive behind the Download capability. It
 * maps ssh2's untyped error events into typed `RemoteTransportError`s with a
 * `phase`.
 *
 * THIS IS THE ONLY FILE PERMITTED TO IMPORT `ssh2` (enforced by ESLint
 * `no-restricted-imports`). All other remote code depends on the
 * `RemoteTransport` interface in `transportTypes.ts`. The raw-byte invariant is
 * preserved here: ssh2 yields `Buffer`s with no encoding set, and every channel
 * passes them through undecoded.
 *
 * Security: this module never logs key material, key paths beyond the basename,
 * passwords, or full identity contents.
 */
import { Client, utils as ssh2Utils } from 'ssh2';
import type {
  Client as Ssh2Client,
  ClientChannel,
  ConnectConfig,
  ReadStreamOptions,
  SFTPWrapper,
  VerifyCallback,
} from 'ssh2';
import type { Readable } from 'node:stream';
import { Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ConnectionState, RemoteConnectionSpec, StatResult } from '../types';
import { resolveSshTarget } from './sshConfigResolve';
import { logger } from '../../logger';
import {
  appHostKeyTrust,
  knownKeyTypes,
  readKnownHostsFile,
  verifyHostKey,
  type HostKeyRefusal,
  type HostKeyOffer,
  type HostKeyTrust,
  type HostKeyVerdict,
} from './knownHosts';
import {
  ChannelOpenRefusedError,
  RemoteTransportError,
  type DuplexChannel,
  type ExecOptions,
  type ExecResult,
  type HostKeyPolicy,
  type ProvisionSession,
  type RemoteConnectOptions,
  type RemoteTransport,
} from './transportTypes';

/** Default time to wait for the SSH handshake before failing. */
const DEFAULT_READY_TIMEOUT_MS = 20_000;

/** A connect attempt the host-key check stopped: why, and the key the host presented. */
interface HostKeyStop {
  refusal: HostKeyRefusal;
  host: string;
  port: number;
  key: Buffer;
}

/** The host-key algorithms the client offers by default, most preferred first. */
const SERVER_HOST_KEY_ALGORITHMS = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
  'ssh-rsa',
];

/** The algorithms under which a host presents a key of this known-hosts type. */
function algorithmsForKeyType(type: string): string[] {
  if (type === 'ssh-rsa') return ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];
  return SERVER_HOST_KEY_ALGORITHMS.includes(type) ? [type] : [];
}

/**
 * Map a failed channel open to a typed error. ssh2 reports the server's
 * SSH_MSG_CHANNEL_OPEN_FAILURE (and a CHANNEL_CLOSE answering an open) as an
 * Error whose message starts with "(SSH) Channel open failure" and that carries
 * `reason`; that is a refusal on a live connection (`ChannelOpenRefusedError`),
 * which the shared host pool retries on another connection. Anything else keeps
 * the generic `phase:'connect'` mapping.
 */
function channelOpenError(op: string, err: Error): RemoteTransportError {
  if (/channel open failure/i.test(err.message)) {
    const reason = (err as { reason?: unknown }).reason;
    return new ChannelOpenRefusedError(
      `${op} failed: ${err.message}`,
      '',
      typeof reason === 'number' ? reason : undefined,
      err,
    );
  }
  return new RemoteTransportError(`${op} failed: ${err.message}`, '', 'connect', err);
}

/**
 * Close an ssh2 channel without throwing. On a connection that already died,
 * ssh2's `Channel.close()` writes a CHANNEL_CLOSE through the torn-down protocol,
 * which throws (`Invalid Zlib instance` once zlib compression was negotiated).
 * The channel is gone either way, so a close is best-effort and never throws.
 */
function closeChannelQuietly(channel: ClientChannel): void {
  try {
    channel.close();
  } catch (err) {
    logger.debug(
      `SSH channel close failed (connection already gone): ${err instanceof Error ? err.message : String(err)}`,
      'remote-connect',
    );
  }
}

/** The ssh2 `Channel` methods that build a packet through the connection's protocol. */
type ProtocolOp = 'eof' | 'close' | '_write';

/**
 * Make a channel's own operations safe once its connection is gone.
 *
 * When a connection dies, ssh2 tears its protocol down (on the socket's `end` and
 * `close`) and never marks the channels' outgoing side closed: it stays `open` for
 * good. Every later `end()` (CHANNEL_EOF), `close()` (CHANNEL_CLOSE), `destroy()`
 * (both) and `write()` (CHANNEL_DATA) of such a channel therefore still builds a
 * packet through the dead protocol, which throws SYNCHRONOUSLY into the caller
 * (`Invalid Zlib instance` once zlib compression was negotiated, which this
 * transport offers to every server). The callers are whoever holds the channel (the
 * mux bridge, the helper RPC client, an agent attach), and they close it exactly
 * when they are told the connection was lost, so one such throw used to end the
 * loss report itself.
 *
 * The three methods that reach the protocol are wrapped on the channel instance: a
 * throw is logged and dropped. An EOF or close that cannot be sent is not needed
 * (the channel is gone); data that cannot be sent is dropped and its write
 * completes (ssh2's own write on a closed channel returns without calling back, which
 * would stall the writer), and the reader's side of the channel has ended or is about to, which is what tells
 * its owner.
 */
function guardChannelOps(channel: ClientChannel): void {
  const raw = channel as unknown as Partial<Record<ProtocolOp, (...args: unknown[]) => unknown>>;
  const guard = (op: ProtocolOp, dropped: (args: unknown[]) => void): void => {
    const original = raw[op];
    if (typeof original !== 'function') return;
    raw[op] = function guarded(this: unknown, ...args: unknown[]): unknown {
      try {
        return original.apply(this, args);
      } catch (err) {
        logger.debug(
          `SSH channel ${op === '_write' ? 'write' : op} dropped (connection already gone): ` +
            `${err instanceof Error ? err.message : String(err)}`,
          'remote-connect',
        );
        dropped(args);
        return undefined;
      }
    };
  };
  guard('eof', () => undefined);
  guard('close', () => undefined);
  // `_write(chunk, encoding, callback)`: the write completes, or the stream would
  // stay mid-write and a later `end()` would never finish.
  guard('_write', (args) => {
    const done = args[2];
    if (typeof done === 'function') (done as () => void)();
  });
}

export class Ssh2Transport implements RemoteTransport {
  private conn: Ssh2Client | null = null;
  private stateValue: ConnectionState = 'disconnected';
  private readonly stateHandlers = new Set<(s: ConnectionState) => void>();
  /** Long-lived exec channels must finish before their parent SSH connection. */
  private readonly streams = new Set<ClientChannel>();
  /** Set by the host verifier when it refuses the key of the attempt in flight. */
  private hostKeyStop: HostKeyStop | null = null;
  /** Bumped by every connect, disconnect and destroy: a connect that waited on the user checks it is still the one. */
  private connectSeq = 0;

  /** Current connection state. */
  state(): ConnectionState {
    return this.stateValue;
  }

  /** Subscribe to state transitions. Returns an unsubscribe function. */
  onStateChange(cb: (state: ConnectionState) => void): () => void {
    this.stateHandlers.add(cb);
    return () => this.stateHandlers.delete(cb);
  }

  private setState(state: ConnectionState): void {
    this.stateValue = state;
    for (const cb of this.stateHandlers) cb(state);
  }

  /**
   * Construct the underlying ssh2 client. Exists as a protected seam so unit
   * tests can inject a fake `Client` (there is no other injection point).
   */
  protected createClient(): Ssh2Client {
    return new Client();
  }

  /**
   * Construct the (unconnected) TCP socket handed to ssh2 as `sock`. A protected
   * seam so tests that stub `createClient` never open a real socket, and so a
   * test can observe the socket's setup.
   */
  protected createSocket(): Socket {
    return new Socket();
  }

  /**
   * The app's host-key trust: its own known-hosts file and main's first-use
   * question. A protected seam so tests supply a temporary file and an answer.
   */
  protected hostKeyTrust(): HostKeyTrust {
    return appHostKeyTrust();
  }

  /**
   * Make a new channel's operations safe on a connection that is gone
   * (`guardChannelOps`). A protected seam so a test can show that the loss report of
   * the layers above does not depend on it.
   */
  protected guardChannel(channel: ClientChannel): void {
    guardChannelOps(channel);
  }

  /**
   * Open the TCP connection ssh2 runs over, with Nagle's algorithm off before a
   * byte is sent. SSH is request/response over small packets (a channel open, an
   * exec, an SFTP read request); with Nagle on, each small write waits for the
   * peer's delayed ACK (measured ~85 ms per channel open/exec, and an 8 MiB SFTP
   * read taking 3.2 s instead of 0.15 s). ssh2 does not expose the socket it
   * creates, so we create it, set no-delay, connect it, and pass it as ssh2's
   * documented `sock` option: ssh2 waits for its `connect` before writing. Node
   * records a no-delay set before connect and applies it to the handle as the
   * connection completes, before `connect` is emitted.
   */
  private openSocket(host: string, port: number): Socket {
    const sock = this.createSocket();
    sock.setNoDelay(true);
    // What ssh2 does to the socket it creates itself.
    sock.setMaxListeners(0);
    sock.connect({ host, port });
    return sock;
  }

  /**
   * The live, connected ssh2 client, or `null` after `reject`ing — so callers
   * inside a Promise executor surface a rejection (not a synchronous throw) when
   * not connected, satisfying the "exec rejects when not connected" contract.
   * Private — the ssh2 handle must never leak past this file (no `client()`).
   */
  private tryClient(reject: (err: RemoteTransportError) => void): Ssh2Client | null {
    if (!this.conn || this.stateValue !== 'connected') {
      reject(new RemoteTransportError('SSH client is not connected', '', 'connect'));
      return null;
    }
    return this.conn;
  }

  /**
   * Open the SSH connection. Resolves on `ready`; rejects with a
   * `RemoteTransportError` on error or handshake timeout, transitioning state to
   * `failed`. Auth uses the explicit identity key when provided, otherwise falls
   * through to the SSH agent at `$SSH_AUTH_SOCK`.
   *
   * The host key is checked against the user's known_hosts and the app's own
   * known-hosts file (`knownHosts.ts`). Anything but a match rejects with
   * `phase:'hostkey'`. The one exception is a host no line names: the handshake is
   * ended, the user is asked in main's own dialog with the key's fingerprint, and
   * only on their yes (which records the key) is the connection opened ONCE more,
   * where the recorded key is checked like any other. The question is asked with
   * no handshake pending, so no handshake timeout runs against the user.
   */
  async connect(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): Promise<void> {
    if (this.conn) {
      await this.disconnect();
    }

    this.setState('connecting');
    const seq = ++this.connectSeq;

    let stop = await this.connectOnce(spec, opts);
    if (stop?.refusal.kind === 'unknown' && (opts?.hostKeyPolicy?.tofu ?? true)) {
      let offer: HostKeyOffer;
      try {
        offer = await this.hostKeyTrust().offer(stop.host, stop.port, stop.key, spec.host);
      } catch (err) {
        // Nothing may escape with the state left `connecting`: a failed question is a refusal.
        offer = { result: 'not-recorded', detail: err instanceof Error ? err.message : String(err) };
      }
      if (seq !== this.connectSeq) {
        // Disconnected, destroyed or connected again while the user was asked.
        throw new RemoteTransportError('SSH connect was cancelled', spec.host, 'connect');
      }
      if (offer.result === 'pinned') {
        stop = await this.connectOnce(spec, opts);
      } else if (offer.result === 'declined') {
        stop = { ...stop, refusal: { kind: 'declined' } };
      } else {
        stop = { ...stop, refusal: { kind: 'not-recorded', detail: offer.detail } };
      }
    }
    if (stop) {
      const message = this.hostKeyTrust().refused(stop.refusal, stop);
      this.setState('failed');
      // The sentence names the resolved host; say which project host that is when it is an alias.
      const alias = spec.host.toLowerCase() === stop.host.toLowerCase() ? '' : ` for ${spec.host}`;
      throw new RemoteTransportError(`Host key verification failed${alias}: ${message}`, spec.host, 'hostkey');
    }
  }

  /**
   * One handshake. Resolves `null` once connected, or the host-key stop when the
   * verifier refused the key (the socket is closed, the state is left
   * `connecting` for `connect` to settle). Every other failure rejects with the
   * state `failed`.
   */
  private async connectOnce(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): Promise<HostKeyStop | null> {
    this.hostKeyStop = null;
    const config = await this.buildConnectConfig(spec, opts).catch((err: unknown) => {
      this.setState('failed');
      throw err;
    });

    const conn = this.createClient();
    this.conn = conn;
    let sock: Socket;
    try {
      sock = this.openSocket(config.host ?? spec.host, config.port ?? spec.port);
    } catch (err) {
      // e.g. ERR_SOCKET_BAD_PORT for an out-of-range ~/.ssh/config Port.
      this.conn = null;
      this.setState('failed');
      const message = err instanceof Error ? err.message : String(err);
      throw new RemoteTransportError(message, spec.host, 'connect', err);
    }
    config.sock = sock;

    // Display target: show the alias AND what it resolved to, so a failure makes
    // it obvious whether ~/.ssh/config resolution happened.
    const target =
      config.host === spec.host
        ? `${spec.host}:${config.port}`
        : `${spec.host} -> ${config.host}:${config.port}`;

    return new Promise<HostKeyStop | null>((resolve, reject) => {
      let settled = false;

      const cleanup = (): void => {
        conn.removeListener('ready', onReady);
        conn.removeListener('error', onError);
        conn.removeListener('timeout', onTimeout);
      };

      const onReady = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.attachLifecycleListeners(conn);
        this.setState('connected');
        resolve(null);
      };

      /** End this attempt's client and socket. False when the attempt already settled. */
      const teardown = (): boolean => {
        if (settled) return false;
        settled = true;
        cleanup();
        if (this.conn === conn) this.conn = null;
        try {
          conn.end();
        } catch {
          // best-effort teardown; the connection already failed.
        }
        // ssh2 may not have taken the socket (a synchronous throw from
        // conn.connect): close it ourselves, and keep a late socket error from
        // becoming an unhandled 'error' event.
        sock.on('error', () => undefined);
        sock.destroy();
        return true;
      };

      const fail = (
        phase: RemoteTransportError['phase'],
        message: string,
        cause?: unknown,
      ): void => {
        if (!teardown()) return;
        this.setState('failed');
        reject(new RemoteTransportError(message, spec.host, phase, cause));
      };

      const onError = (err: Error & { level?: string }): void => {
        // Our own verifier refused the key: ssh2 reports that as a handshake error
        // ("Host denied (verification failed)"). What was refused, and why, is what
        // the verifier recorded, not what the error text says.
        const stop = this.hostKeyStop;
        if (stop) {
          if (teardown()) resolve(stop);
          return;
        }
        if (/host key verification|hostkey|host-key|host denied/i.test(err.message)) {
          fail('hostkey', `Host key verification failed for ${target}: ${err.message}`, err);
          return;
        }
        const phase = /authentication/i.test(err.message) ? 'auth' : 'connect';
        fail(phase, `SSH connection to ${target} failed: ${err.message}`, err);
      };

      const onTimeout = (): void => {
        fail('timeout', `SSH connection to ${target} timed out`);
      };

      conn.once('ready', onReady);
      conn.once('error', onError);
      conn.once('timeout', onTimeout);

      try {
        conn.connect(config);
      } catch (err) {
        fail('connect', `Failed to initiate SSH connection to ${target}`, err);
      }
    });
  }

  /** Cleanly end the connection. Idempotent. */
  async disconnect(): Promise<void> {
    this.connectSeq += 1;
    const conn = this.conn;
    this.conn = null;
    if (!conn) {
      this.setState('disconnected');
      return;
    }

    await Promise.all([...this.streams].map((channel) => this.closeStream(channel)));

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      conn.once('close', finish);
      conn.once('end', finish);
      try {
        conn.end();
      } catch {
        finish();
      }
      // Fallback in case neither event fires (already-dead socket).
      setTimeout(finish, 1_000).unref?.();
    });

    this.setState('disconnected');
  }

  /** Destroy the socket without the graceful close `disconnect()` waits for. */
  destroy(): void {
    this.connectSeq += 1;
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      try {
        conn.destroy();
      } catch {
        // already destroyed
      }
    }
    this.setState('disconnected');
  }

  /**
   * Listeners that keep `stateValue` in sync after a successful connect. An
   * unexpected close transitions to `disconnected` (reconnect is a later task).
   */
  private attachLifecycleListeners(conn: Ssh2Client): void {
    // After `ready`, ssh2 reports a socket error or a keepalive timeout as an
    // 'error' event and then closes. Without a listener an EventEmitter 'error'
    // throws; the 'close' below is what moves the state.
    conn.on('error', (err: Error & { level?: string }) => {
      logger.warn(`SSH connection error after ready: ${err.message}`, 'remote-connect');
      // Make sure the 'close' that moves the state follows (ssh2 already destroys
      // the socket on a keepalive timeout; this covers every other late error).
      if (this.conn === conn) conn.destroy();
    });
    conn.once('close', () => {
      if (this.conn === conn) {
        this.conn = null;
        this.setState('disconnected');
      }
    });
  }

  /**
   * Run a one-shot command. stdout/stderr captured separately; `code` is `null`
   * on signal death. Never rejects on a non-zero exit (lenient — callers decide).
   * Rejects with `RemoteTransportError` when not connected. `timeoutMs`
   * force-closes the channel and resolves with whatever was collected.
   */
  exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    return new Promise<ExecResult>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.exec(command, (err, channel) => {
        if (err) {
          reject(channelOpenError('exec', err));
          return;
        }
        opts?.onChannelOpen?.();
        let out = '';
        let errOut = '';
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (code: number | null): void => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve({ stdout: out, stderr: errOut, code });
        };
        if (opts?.timeoutMs !== undefined) {
          timer = setTimeout(() => {
            closeChannelQuietly(channel);
            finish(null);
          }, opts.timeoutMs);
          timer.unref?.();
        }
        channel.on('data', (d: Buffer) => {
          out += d.toString('utf8');
        });
        channel.stderr?.on('data', (d: Buffer) => {
          errOut += d.toString('utf8');
        });
        channel.on('close', (code: number | null) => finish(code ?? null));
      });
    });
  }

  /**
   * Open a long-lived stdio duplex (raw bytes) — the helper RPC transport. An
   * ssh2 exec channel is both a writable (stdin) and a readable (stdout) and
   * emits `'data'`/`'end'`/`'error'`, satisfying `DuplexChannel` directly.
   */
  execStream(command: string): Promise<DuplexChannel> {
    return new Promise<DuplexChannel>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.exec(command, (err, channel) => {
        if (err) {
          reject(channelOpenError('execStream', err));
          return;
        }
        this.guardChannel(channel);
        this.streams.add(channel);
        channel.once('close', () => this.streams.delete(channel));
        channel.once('error', () => this.streams.delete(channel));
        resolve({
          stdin: channel,
          stdout: channel,
          stderr: channel.stderr,
          close: () => closeChannelQuietly(channel),
        });
      });
    });
  }

  private closeStream(channel: ClientChannel): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        this.streams.delete(channel);
        resolve();
      };
      channel.once('close', finish);
      channel.once('error', finish);
      try {
        channel.end();
      } catch {
        finish();
        return;
      }
      setTimeout(finish, 1_000).unref?.();
    });
  }

  /**
   * Begin a file-provisioning session over a SINGLE SFTP session, matching the
   * prior open-once / end-in-finally behavior.
   */
  beginProvision(): Promise<ProvisionSession> {
    return new Promise<ProvisionSession>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.sftp((err, sftp) => {
        if (err) {
          reject(channelOpenError('open SFTP', err));
          return;
        }
        // ssh2 emits the connection's `close` before it fails the requests still
        // waiting on its channels, so the session is marked in time for those.
        const gone = (): void => markSftpGone(sftp);
        conn.prependOnceListener('close', gone);
        sftp.once('close', () => conn.removeListener('close', gone));
        resolve(
          new Ssh2ProvisionSession(
            sftp,
            () => this.conn === conn && this.stateValue === 'connected',
          ),
        );
      });
    });
  }

  /** Resolve a path over a fresh SFTP channel, closing it after the response. */
  realpath(remotePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.sftp((err, sftp) => {
        if (err) {
          reject(channelOpenError('open SFTP', err));
          return;
        }
        sftp.realpath(remotePath, (error, resolved) => {
          try {
            sftp.end();
          } catch {
            // Already closed.
          }
          if (error) reject(error);
          else resolve(resolved);
        });
      });
    });
  }

  /**
   * Stat a remote path over a fresh, single-use SFTP channel (D2: opened per
   * call, ended in this callback before resolving — matching `beginProvision`'s
   * open-per-operation precedent rather than a cached long-lived channel that
   * could go stale across a reconnect). A stat failure (missing path,
   * permission denied, etc.) resolves the not-found shape rather than
   * rejecting; only a connect/SFTP-open failure rejects.
   *
   * ssh2 `Stats.mtime` is SECONDS since epoch (unlike Node's `fs.Stats`, which
   * is milliseconds) — multiplied by 1000 before building the ISO string.
   */
  stat(remotePath: string): Promise<StatResult> {
    return new Promise<StatResult>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.sftp((err, sftp) => {
        if (err) {
          reject(channelOpenError('open SFTP', err));
          return;
        }
        sftp.stat(remotePath, (statErr, stats) => {
          try {
            sftp.end();
          } catch {
            // already closed
          }
          if (statErr) {
            resolve({ exists: false, size: 0, isDir: false, mtime: null });
            return;
          }
          resolve({
            exists: true,
            size: stats.size,
            isDir: stats.isDirectory(),
            mtime: new Date(stats.mtime * 1000).toISOString(),
            isFile: stats.isFile(),
          });
        });
      });
    });
  }

  /**
   * Open a byte-exact read stream over SFTP (the Download capability's byte
   * source; see the NON-GOAL doc on `RemoteTransport.createReadStream` for why
   * `start`/`end` exist). D2: a fresh SFTP channel per call; `release()` ends
   * it exactly once, wired to BOTH `'close'` (normal EOF, and an early
   * `stream.destroy()`) and `'error'` (a failed read) so the channel never
   * leaks on any exit path, including a transport disconnect mid-stream
   * (which errors/closes the stream, which releases the channel via these same
   * hooks). Stream errors are never swallowed — only the release listener is
   * attached here, so `pipeline`/consumer error handling still fires. A lost
   * connection fails the stream itself (`lost` below), read in flight or not.
   */
  createReadStream(remotePath: string, opts?: { start?: number; end?: number }): Promise<Readable> {
    return new Promise<Readable>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.sftp((err, sftp) => {
        if (err) {
          reject(channelOpenError('open SFTP', err));
          return;
        }
        const streamOpts: ReadStreamOptions = {};
        if (opts?.start !== undefined) streamOpts.start = opts.start;
        if (opts?.end !== undefined) streamOpts.end = opts.end;
        const stream = sftp.createReadStream(remotePath, streamOpts);
        // A read asked of a session whose connection is gone is never answered, so
        // the stream is failed as the connection closes. ssh2 emits that `close`
        // before it fails the session's waiting requests, among them the handle
        // close of this destroy, which is what completes it.
        const lost = (): void => {
          stream.destroy(new RemoteTransportError('SSH connection lost', '', 'connect'));
        };
        conn.prependOnceListener('close', lost);
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          conn.removeListener('close', lost);
          try {
            sftp.end();
          } catch {
            // already closed
          }
        };
        stream.once('close', release);
        stream.once('error', release);
        resolve(stream);
      });
    });
  }

  /**
   * Build the ssh2 connect config, resolving the identity key if specified.
   *
   * When `spec.host` is a `~/.ssh/config` `Host` alias, its
   * `HostName`/`Port`/`User`/`IdentityFile` are resolved and merged in. ssh2 does
   * not read `~/.ssh/config`, so without this an alias-based host fails with
   * `getaddrinfo ENOTFOUND <alias>`. Precedence is spec-explicit > config >
   * default (OQ-1): the resolved `HostName` always replaces the alias; config
   * `User`/`IdentityFile` apply only when the spec leaves them empty; config
   * `Port` applies only when the spec port is the default (22). A plain
   * hostname/IP yields an empty resolution and behaves exactly as before (FR4).
   */
  private async buildConnectConfig(
    spec: RemoteConnectionSpec,
    opts?: RemoteConnectOptions,
  ): Promise<ConnectConfig> {
    const target = opts?.target ?? resolveSshTarget(spec);
    const { host, port, identityPath } = target;
    const username = target.user;

    // Diagnostic: surface whether ~/.ssh/config resolved the host. A connect
    // failure otherwise can't be told apart from "resolution never ran". No
    // secrets — alias, resolved host/port/user and identity basename only.
    logger.info(
      `ssh-config resolve: "${spec.host}" -> host=${host} port=${port} user=${username} ` +
        `identity=${identityPath ? basename(identityPath) : 'agent'} ` +
        (target.resolvedHostName
          ? '(resolved from ~/.ssh/config)'
          : '(no HostName matched in ~/.ssh/config; using host as-is)'),
      'remote-connect',
    );

    const hostKeyOrder = this.serverHostKeyOrder(host, port, opts?.hostKeyPolicy);
    const config: ConnectConfig = {
      host,
      port,
      username,
      readyTimeout: opts?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      // Verify the host key against the RESOLVED host (FR3), not the alias, so
      // the known_hosts token matches the real host.
      hostVerifier: this.buildHostVerifier(host, port, opts?.hostKeyPolicy),
      // Offer SSH transport compression, preferred over none. The RPC payloads
      // (unified diffs, file content, JSON frames) are highly compressible text,
      // so a server that supports zlib shrinks the dominant bytes on the wire.
      // `none` stays in the list as a fallback so a server without zlib still
      // negotiates successfully — compression is best-effort, never required.
      algorithms: {
        compress: ['zlib@openssh.com', 'zlib', 'none'],
        ...(hostKeyOrder ? { serverHostKey: hostKeyOrder } : {}),
      },
    };
    if (opts?.keepalive) {
      config.keepaliveInterval = opts.keepalive.intervalMs;
      config.keepaliveCountMax = opts.keepalive.countMax;
    }

    const agentSock = process.env.SSH_AUTH_SOCK;

    if (identityPath) {
      let keyBuf: Buffer;
      try {
        keyBuf = await readFile(identityPath);
      } catch (err) {
        throw new RemoteTransportError(
          `Failed to read SSH identity file "${basename(identityPath)}"`,
          spec.host,
          'identity',
          err,
        );
      }

      // ssh2 parses `privateKey` SYNCHRONOUSLY inside conn.connect() and THROWS
      // when it can't parse the key — overwhelmingly because the key is
      // passphrase-protected and no passphrase is supplied (we have no UI to
      // collect one). parseKey() reports that as a returned Error (it does not
      // throw), so we gate on it here: a usable key is passed as privateKey; an
      // unusable one falls back to the SSH agent (where a decrypted copy of the
      // key typically lives — which is why native `ssh` works), exactly as the
      // agent-only branch below. Only when no agent is available do we fail, with
      // an actionable message instead of an opaque synchronous connect throw.
      const parsed = ssh2Utils.parseKey(keyBuf);
      if (parsed instanceof Error) {
        if (agentSock) {
          config.agent = agentSock;
          logger.warn(
            `SSH identity "${basename(identityPath)}" is not usable directly ` +
              `(${parsed.message}); falling back to the SSH agent`,
            'remote-connect',
          );
        } else {
          throw new RemoteTransportError(
            `SSH identity "${basename(identityPath)}" is passphrase-protected or ` +
              `unparseable, and no SSH agent is available (SSH_AUTH_SOCK is unset). ` +
              `Load the key with \`ssh-add\` and retry.`,
            spec.host,
            'identity',
            parsed,
          );
        }
      } else {
        config.privateKey = keyBuf;
        // Offer the agent as an additional auth method when present, matching
        // native ssh (which also tries agent keys). Harmless when the key works.
        if (agentSock) config.agent = agentSock;
      }
    } else {
      if (!agentSock) {
        throw new RemoteTransportError(
          'No SSH identity provided and SSH_AUTH_SOCK is not set (no agent available)',
          spec.host,
          'auth',
        );
      }
      config.agent = agentSock;
    }

    return config;
  }

  /**
   * The user's and the system's known-hosts files, read only. An explicit
   * `knownHostsPath` replaces the whole default set (its own override seam).
   * A system file that exists and cannot be read refuses like any other.
   */
  protected userKnownHostsFiles(policy?: HostKeyPolicy): string[] {
    if (policy?.knownHostsPath !== undefined) return [policy.knownHostsPath];
    return [
      join(homedir(), '.ssh', 'known_hosts'),
      join(homedir(), '.ssh', 'known_hosts2'),
      '/etc/ssh/ssh_known_hosts',
    ];
  }

  /** The known-hosts files a host key is checked against: the user's and the system's, then the app's own. */
  private hostKeyFiles(policy?: HostKeyPolicy): string[] {
    return [...this.userKnownHostsFiles(policy), this.hostKeyTrust().pinnedPath()];
  }

  /**
   * Ask the host first for a key of a type already recorded for it, as OpenSSH
   * does. ssh2 otherwise negotiates by its own order (ed25519 first), so a host
   * recorded with, say, only its ECDSA key would present a key of another type and
   * be refused although nothing changed. Best effort: a file that cannot be read
   * here changes no order (the verifier is what refuses).
   *
   * ssh2 keeps a listed algorithm where it stands, so the others are removed and
   * appended again (the keys of this object are applied in order). The pattern
   * appends only what this build of ssh2 supports.
   */
  private serverHostKeyOrder(
    host: string,
    port: number,
    policy?: HostKeyPolicy,
  ): NonNullable<ConnectConfig['algorithms']>['serverHostKey'] | undefined {
    let types: string[];
    try {
      const entries = this.hostKeyFiles(policy).flatMap((file) => readKnownHostsFile(file).entries);
      types = knownKeyTypes(entries, host, port);
    } catch {
      return undefined;
    }
    const known = new Set(types.flatMap(algorithmsForKeyType));
    const others = SERVER_HOST_KEY_ALGORITHMS.filter((algorithm) => !known.has(algorithm));
    if (known.size === 0 || others.length === 0) return undefined;
    const order = { remove: others, append: [new RegExp(`^(?:${others.join('|')})$`)], prepend: [] };
    return order as unknown as NonNullable<ConnectConfig['algorithms']>['serverHostKey'];
  }

  /**
   * Build the ssh2 `hostVerifier`. The presented host key (raw SSH wire bytes) is
   * checked by `verifyHostKey` against the user's known_hosts and the app's own
   * known-hosts file: only a recorded key that is this key verifies. Every other
   * verdict (changed, revoked, unverifiable, unknown) refuses the handshake and is
   * recorded in `hostKeyStop` for `connect`, which alone may ask the user about an
   * unknown host. Nothing is accepted here that is not recorded.
   *
   * `host`/`port` are the RESOLVED values (after `~/.ssh/config` alias
   * resolution), so the lookup matches the real host (FR3).
   */
  private buildHostVerifier(
    host: string,
    port: number,
    policy?: HostKeyPolicy,
  ): (key: Buffer, verify: VerifyCallback) => void {
    return (key: Buffer, verify: VerifyCallback): void => {
      let verdict: HostKeyVerdict;
      try {
        verdict = verifyHostKey({ host, port, key, canonical: parsePublicKeyBytes }, this.hostKeyFiles(policy));
      } catch (err) {
        // The app's own file could not even be named: nothing can be verified.
        const detail = err instanceof Error ? err.message : String(err);
        verdict = { kind: 'unverifiable', why: 'unreadable-file', detail };
      }
      if (verdict.kind !== 'ok') this.hostKeyStop = { refusal: verdict, host, port, key: Buffer.from(key) };
      verify(verdict.kind === 'ok');
    };
  }
}

/** SFTP status codes (ssh2 reports them as `error.code`) that provisioning reacts to. */
const SFTP_STATUS_NO_SUCH_FILE = 2;
const SFTP_STATUS_OP_UNSUPPORTED = 8;

/** The server cannot do `posix-rename@openssh.com`; the caller falls back to plain rename. */
class PosixRenameUnavailable extends Error {
  constructor(override readonly cause: unknown) {
    super('server does not support posix-rename@openssh.com');
    this.name = 'PosixRenameUnavailable';
  }
}

/**
 * Tell ssh2 that an SFTP session's connection is gone.
 *
 * ssh2 leaves a dead connection's SFTP session `open` on its outgoing side, like
 * any other channel (see `guardChannelOps`), and its own file transfer closes the
 * remote handle on such a session when the connection's end fails a write. That
 * close is a request on the dead connection: with zlib it throws inside ssh2's
 * channel cleanup (an uncaught exception that also leaves the connection's other
 * channels unclosed), without zlib it is never answered and the transfer never
 * calls back. With the outgoing side marked closed, ssh2 skips it.
 */
function markSftpGone(sftp: SFTPWrapper): void {
  const outgoing = (sftp as unknown as { outgoing?: { state?: string } }).outgoing;
  if (outgoing) outgoing.state = 'closed';
}

/**
 * A scoped SFTP-backed provisioning session.
 *
 * A request made on a session whose connection is gone is never answered (ssh2
 * fails only the requests that were waiting when the connection closed), so every
 * request goes through `live`, which refuses it at once. That includes a request
 * made from another request's failure callback, which ssh2 runs while it cleans the
 * dead connection up.
 */
class Ssh2ProvisionSession implements ProvisionSession {
  private ended = false;
  /** The session for one request, or `null` after `refuse` when its connection is gone. */
  private readonly live: (refuse: (err: RemoteTransportError) => void) => SFTPWrapper | null;
  private readonly endSession: () => void;

  constructor(sftp: SFTPWrapper, connected: () => boolean) {
    this.live = (refuse) => {
      if (connected()) return sftp;
      refuse(new RemoteTransportError('SSH client is not connected', '', 'connect'));
      return null;
    };
    this.endSession = () => sftp.end();
  }

  exists(path: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.live(() => resolve(false))?.exists(path, (has) => resolve(has));
    });
  }

  mkdirp(dir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.live(reject)?.mkdir(dir, (err) => {
        // Tolerate "already exists" (ssh2 surfaces it as a generic failure);
        // re-check existence to decide whether this is fatal.
        if (!err) {
          resolve();
          return;
        }
        const failed = (): void =>
          reject(
            new RemoteTransportError(`failed to create ${dir}: ${err.message}`, '', 'connect', err),
          );
        this.live(failed)?.exists(dir, (exists) => {
          if (exists) resolve();
          else failed();
        });
      });
    });
  }

  uploadExecutable(localPath: string, remotePath: string, mode: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.live(reject)?.fastPut(localPath, remotePath, (putErr) => {
        if (putErr) {
          reject(
            new RemoteTransportError(`upload failed: ${putErr.message}`, '', 'connect', putErr),
          );
          return;
        }
        this.live(reject)?.chmod(remotePath, mode, (chmodErr) => {
          if (chmodErr) {
            reject(
              new RemoteTransportError(
                `chmod failed: ${chmodErr.message}`,
                '',
                'connect',
                chmodErr,
              ),
            );
          } else {
            resolve();
          }
        });
      });
    });
  }

  /**
   * Upload beside, then rename over. A running copy keeps its inode (an in-place
   * overwrite of a running binary fails with "text file busy"), and the final path
   * never holds a partial file. The `.incoming-*` temporary is removed on ANY
   * failure so a refused rename or a dropped upload cannot strand a copy of the
   * binary on the host.
   *
   * The rename is OpenSSH's `posix-rename@openssh.com` (atomic, replaces an existing
   * destination). A server without it (a non-OpenSSH SFTP subsystem) falls back to
   * remove-then-rename — SFTP v3's plain `rename` refuses an existing destination.
   * That path is NOT atomic (the name is briefly absent, and a failure between the
   * two steps leaves it absent, which the next provision treats as "upload"), but
   * it keeps the property that matters here: unlinking a running binary does not
   * disturb the process executing it.
   */
  async replaceExecutable(localPath: string, remotePath: string, mode: number): Promise<void> {
    const temporaryPath = `${remotePath}.incoming-${randomUUID()}`;
    try {
      await this.uploadExecutable(localPath, temporaryPath, mode);
      await this.renameOver(temporaryPath, remotePath);
    } catch (err) {
      await this.unlinkQuietly(temporaryPath);
      throw err;
    }
  }

  private async renameOver(source: string, destination: string): Promise<void> {
    try {
      await this.posixRename(source, destination);
      return;
    } catch (err) {
      if (!(err instanceof PosixRenameUnavailable)) throw err;
    }
    await this.unlinkIfPresent(destination);
    await new Promise<void>((resolve, reject) => {
      this.live(reject)?.rename(source, destination, (err) => {
        if (err) {
          reject(new RemoteTransportError(`rename failed: ${err.message}`, '', 'connect', err));
        } else {
          resolve();
        }
      });
    });
  }

  /** `posix-rename@openssh.com`; rejects with `PosixRenameUnavailable` when the server lacks it. */
  private posixRename(source: string, destination: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const sftp = this.live(reject);
      if (!sftp) return;
      try {
        sftp.ext_openssh_rename(source, destination, (err) => {
          if (!err) {
            resolve();
          } else if ((err as { code?: unknown }).code === SFTP_STATUS_OP_UNSUPPORTED) {
            reject(new PosixRenameUnavailable(err));
          } else {
            reject(
              new RemoteTransportError(`atomic rename failed: ${err.message}`, '', 'connect', err),
            );
          }
        });
      } catch (err) {
        // ssh2 throws synchronously when the server did not advertise the extension.
        reject(new PosixRenameUnavailable(err));
      }
    });
  }

  /** Remove `path`; a path that is already gone is success. */
  private unlinkIfPresent(path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.live(reject)?.unlink(path, (err) => {
        if (!err || (err as { code?: unknown }).code === SFTP_STATUS_NO_SUCH_FILE) {
          resolve();
        } else {
          reject(
            new RemoteTransportError(
              `failed to remove ${path}: ${err.message}`,
              '',
              'connect',
              err,
            ),
          );
        }
      });
    });
  }

  /** Best-effort cleanup: never throws, never rejects, whatever state the channel is in. */
  private unlinkQuietly(path: string): Promise<void> {
    return new Promise<void>((resolve) => {
      try {
        this.live(() => resolve())?.unlink(path, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    try {
      this.endSession();
    } catch {
      // already closed
    }
  }
}

/**
 * Parse raw SSH-format public key bytes (the key ssh2 hands the hostVerifier, or a
 * known-hosts line's key) into a canonical public-SSH byte buffer for comparison.
 * Returns null if unparseable.
 */
function parsePublicKeyBytes(key: Buffer): Buffer | null {
  const parsed = ssh2Utils.parseKey(key);
  if (parsed instanceof Error) return null;
  try {
    return parsed.getPublicSSH();
  } catch {
    return null;
  }
}

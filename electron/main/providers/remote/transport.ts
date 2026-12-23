/**
 * Ssh2Transport — the default `RemoteTransport` implementation, backed by a
 * single ssh2 `Client`. It owns the wire mechanism: connect/auth lifecycle,
 * one-shot and streaming exec, PTY channels (control-mode + terminals), the
 * SFTP file-provisioning session, and the SFTP `stat`/`createReadStream` read
 * primitive behind the Download capability. It maps ssh2's untyped error
 * events into typed `RemoteTransportError`s with a `phase`.
 *
 * THIS IS THE ONLY FILE PERMITTED TO IMPORT `ssh2` (enforced by ESLint
 * `no-restricted-imports`). All other remote code depends on the
 * `RemoteTransport` interface in `transportTypes.ts`. The raw-byte invariant
 * (CLAUDE.md) is preserved here: ssh2 yields `Buffer`s with no encoding set, and
 * every channel passes them through undecoded.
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
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ConnectionState, RemoteConnectionSpec, StatResult } from '../types';
import { resolveSshTarget } from './sshConfigResolve';
import { logger } from '../../logger';
import { TERMINAL_TERM } from '@shared/tmux';
import {
  ChannelOpenRefusedError,
  RemoteTransportError,
  type DuplexChannel,
  type ExecOptions,
  type ExecResult,
  type HostKeyPolicy,
  type OpenPtyOptions,
  type OpenShellOptions,
  type ProvisionSession,
  type PtyChannel,
  type RemoteConnectOptions,
  type RemoteTransport,
} from './transportTypes';

/** Default time to wait for the SSH handshake before failing. */
const DEFAULT_READY_TIMEOUT_MS = 20_000;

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

/**
 * Wrap an ssh2 `ClientChannel` (which is a PTY/exec stream) as a `PtyChannel`.
 * ssh2 yields raw `Buffer`s (no encoding set), preserving the raw-byte invariant.
 */
function asPtyChannel(channel: ClientChannel): PtyChannel {
  return {
    write: (data: string | Uint8Array) => {
      channel.write(data);
    },
    onData: (cb: (chunk: Uint8Array) => void) => {
      channel.on('data', cb);
    },
    onClose: (cb: () => void) => {
      channel.on('close', cb);
    },
    close: () => closeChannelQuietly(channel),
    // ssh2's setWindow takes rows FIRST, then cols.
    resize: (cols: number, rows: number) => channel.setWindow(rows, cols, 0, 0),
  };
}

export class Ssh2Transport implements RemoteTransport {
  private conn: Ssh2Client | null = null;
  private stateValue: ConnectionState = 'disconnected';
  private readonly stateHandlers = new Set<(s: ConnectionState) => void>();
  /** Long-lived exec channels must finish before their parent SSH connection. */
  private readonly streams = new Set<ClientChannel>();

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
   * through to the SSH agent at `$SSH_AUTH_SOCK`. The host key is verified
   * against known_hosts (a mismatch rejects with `phase:'hostkey'`).
   */
  async connect(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): Promise<void> {
    if (this.conn) {
      await this.disconnect();
    }

    this.setState('connecting');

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

    return new Promise<void>((resolve, reject) => {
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
        resolve();
      };

      const fail = (
        phase: RemoteTransportError['phase'],
        message: string,
        cause?: unknown,
      ): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.conn = null;
        this.setState('failed');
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
        reject(new RemoteTransportError(message, spec.host, phase, cause));
      };

      const onError = (err: Error & { level?: string }): void => {
        // A host-key rejection from our hostVerifier surfaces as an ssh2 error
        // whose message/level mentions host-key verification.
        if (/host key verification|hostkey|host-key/i.test(err.message)) {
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
   * Open a non-login SSH exec channel **with a PTY** — the byobu-safe method for
   * tmux control-mode:
   * - `exec` (not `shell`) skips /etc/profile.d/*byobu* and login scripts that
   *   auto-start tmux/byobu on interactive login channels.
   * - `pty:true` is required by tmux's `-CC` mode (it needs a tty).
   *
   * PTY modes: ECHO=0 disables local echo on the remote PTY so bytes written to
   * the control channel (tmux commands like `new-window\n`) are not echoed back
   * on stdout into the control stream. ISIG=0 disables signal generation
   * (SIGINT/SIGQUIT) from Ctrl-C in the control channel. These are control-PTY
   * hygiene. The returned channel yields raw Buffers (no encoding set),
   * preserving the CLAUDE.md raw-byte invariant.
   */
  openPty(command: string, opts: OpenPtyOptions): Promise<PtyChannel> {
    return new Promise<PtyChannel>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.exec(
        command,
        {
          pty: {
            term: TERMINAL_TERM,
            cols: opts.cols,
            rows: opts.rows,
            width: 0,
            height: 0,
            modes: { ECHO: 0, ISIG: 0 },
          },
        },
        (err, channel) => {
          if (err) {
            reject(channelOpenError('openPty', err));
            return;
          }
          resolve(asPtyChannel(channel));
        },
      );
    });
  }

  /**
   * Open a login/interactive shell channel (raw bytes) — terminals. `term`
   * defaults to `TERMINAL_TERM` (`xterm-256color`).
   */
  openShell(opts: OpenShellOptions): Promise<PtyChannel> {
    return new Promise<PtyChannel>((resolve, reject) => {
      const conn = this.tryClient(reject);
      if (!conn) return;
      conn.shell(
        { term: opts.term ?? TERMINAL_TERM, cols: opts.cols, rows: opts.rows },
        (err, channel) => {
          if (err) {
            reject(channelOpenError('openShell', err));
            return;
          }
          resolve(asPtyChannel(channel));
        },
      );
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
        resolve(new Ssh2ProvisionSession(sftp));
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
   * attached here, so `pipeline`/consumer error handling still fires.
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
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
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
      algorithms: { compress: ['zlib@openssh.com', 'zlib', 'none'] },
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
   * Build the ssh2 `hostVerifier`. The presented host key (raw SSH wire bytes)
   * is compared against the entries in known_hosts for this host:port. An entry
   * that exists but does NOT match is always rejected (closes the silent-accept
   * MITM gap). An unknown host is accepted only under TOFU (the default), which
   * preserves the prior connect-anywhere behavior for first contact.
   *
   * `host`/`port` are the RESOLVED values (after `~/.ssh/config` alias
   * resolution), so the known_hosts lookup matches the real host (FR3).
   */
  private buildHostVerifier(
    host: string,
    port: number,
    policy?: HostKeyPolicy,
  ): (key: Buffer, verify: VerifyCallback) => void {
    const tofu = policy?.tofu ?? true;
    const path = policy?.knownHostsPath ?? join(homedir(), '.ssh', 'known_hosts');
    return (key: Buffer, verify: VerifyCallback): void => {
      const presented = parsePublicKeyBytes(key);
      if (!presented) {
        // We could not parse the presented key; under TOFU accept, else reject.
        verify(tofu);
        return;
      }
      const entries = loadKnownHostKeys(path, host, port);
      if (entries.length === 0) {
        // Host not in known_hosts: accept under TOFU.
        verify(tofu);
        return;
      }
      const match = entries.some((e) => e.equals(presented));
      // Known host: accept iff a recorded key matches; a mismatch is rejected.
      verify(match);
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

/** A scoped SFTP-backed provisioning session. */
class Ssh2ProvisionSession implements ProvisionSession {
  private ended = false;
  constructor(private readonly sftp: SFTPWrapper) {}

  exists(path: string): Promise<boolean> {
    return new Promise((resolve) => {
      this.sftp.exists(path, (has) => resolve(has));
    });
  }

  mkdirp(dir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.mkdir(dir, (err) => {
        // Tolerate "already exists" (ssh2 surfaces it as a generic failure);
        // re-check existence to decide whether this is fatal.
        if (!err) {
          resolve();
          return;
        }
        this.sftp.exists(dir, (exists) => {
          if (exists) resolve();
          else
            reject(
              new RemoteTransportError(
                `failed to create ${dir}: ${err.message}`,
                '',
                'connect',
                err,
              ),
            );
        });
      });
    });
  }

  uploadExecutable(localPath: string, remotePath: string, mode: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.fastPut(localPath, remotePath, (putErr) => {
        if (putErr) {
          reject(
            new RemoteTransportError(`upload failed: ${putErr.message}`, '', 'connect', putErr),
          );
          return;
        }
        this.sftp.chmod(remotePath, mode, (chmodErr) => {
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
      this.sftp.rename(source, destination, (err) => {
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
      try {
        this.sftp.ext_openssh_rename(source, destination, (err) => {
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
      this.sftp.unlink(path, (err) => {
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
        this.sftp.unlink(path, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    try {
      this.sftp.end();
    } catch {
      // already closed
    }
  }
}

/**
 * Parse the raw SSH-format public key bytes ssh2 hands the hostVerifier into a
 * canonical public-SSH byte buffer for comparison. Returns null if unparseable.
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

/**
 * Read the recorded host keys for `host`/`port` from a known_hosts file. Returns
 * canonical public-SSH byte buffers. Hashed (`|1|...`) entries are ignored
 * (cannot match a plaintext host token); non-default ports use the
 * `[host]:port` token form. Any read/parse failure yields an empty list (treated
 * as "unknown host").
 */
function loadKnownHostKeys(path: string, host: string, port: number): Buffer[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const target = port === 22 ? host : `[${host}]:${port}`;
  const altTarget = host; // some files store default-port hosts plainly
  const keys: Buffer[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const [hostsField, keyType, keyB64] = parts;
    if (!hostsField || !keyType || !keyB64) continue;
    if (hostsField.startsWith('|')) continue; // hashed entry — cannot plain-match
    const hostTokens = hostsField.split(',');
    if (!hostTokens.includes(target) && !(port === 22 && hostTokens.includes(altTarget))) {
      continue;
    }
    const parsed = ssh2Utils.parseKey(`${keyType} ${keyB64}`);
    if (parsed instanceof Error) continue;
    try {
      keys.push(parsed.getPublicSSH());
    } catch {
      // skip unparseable entry
    }
  }
  return keys;
}

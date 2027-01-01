/**
 * RemoteTransport — the mechanism-agnostic boundary between the RemoteProvider
 * (and its helper launcher and mux bridge) and the wire that reaches the remote
 * host. Its channels are a one-shot exec, a streaming exec (stdio duplex),
 * provisioning and SFTP reads; it has no PTY channel.
 *
 * The provider depends ONLY on this interface, never on `ssh2` types or a raw
 * client. `Ssh2Transport` is the default implementation; a future native-`ssh`
 * transport plugs in behind `createRemoteTransport()` without touching any
 * consumer (see docs/ARCHITECTURE.md "Remote Transport Provider Boundary").
 *
 * RAW-BYTE INVARIANT: every channel that carries terminal/RPC data delivers the
 * wire bytes **undecoded**. `DuplexChannel.stdout` emits raw `Buffer`s; no layer
 * here UTF-8 decodes the mux/RPC stream.
 */
import type { Readable, Writable } from 'node:stream';
import type { ConnectionState, RemoteConnectionSpec, StatResult } from '../types';
import type { ResolvedSshTarget } from './sshConfigResolve';

/**
 * Phase of the transport lifecycle at which a failure occurred. `RemoteProvider`
 * reads `phase` structurally to surface context, so these values are part of the
 * interface contract (not an ssh2-private detail). `'hostkey'` covers known_hosts
 * verification failures.
 */
export type RemoteTransportErrorPhase =
  | 'auth'
  | 'connect'
  | 'timeout'
  | 'identity'
  | 'hostkey'
  | 'unexpected';

/**
 * Typed, inspectable transport error carrying the host and the failure phase so
 * callers can surface context without re-parsing opaque transport messages.
 * Secrets and full key paths are never embedded.
 */
export class RemoteTransportError extends Error {
  readonly host: string;
  readonly phase: RemoteTransportErrorPhase;
  override readonly cause?: unknown;

  constructor(message: string, host: string, phase: RemoteTransportErrorPhase, cause?: unknown) {
    super(message);
    this.name = 'RemoteTransportError';
    this.host = host;
    this.phase = phase;
    this.cause = cause;
  }
}

/**
 * The server refused to open a channel (SSH_MSG_CHANNEL_OPEN_FAILURE), for example
 * because the connection already carries as many sessions as the server allows
 * (OpenSSH `MaxSessions`). The connection itself is still up. The shared host pool
 * reads this to lower the host's learned channel budget and retry the open on
 * another connection. `reason` is the protocol reason code when the server sent one.
 */
export class ChannelOpenRefusedError extends RemoteTransportError {
  readonly reason: number | undefined;

  constructor(message: string, host: string, reason: number | undefined, cause?: unknown) {
    super(message, host, 'connect', cause);
    this.name = 'ChannelOpenRefusedError';
    this.reason = reason;
  }
}

/**
 * SSH-level keepalive: a probe every `intervalMs` while the connection is idle; the
 * connection is declared dead after `countMax` unanswered probes.
 */
export interface SshKeepalive {
  intervalMs: number;
  countMax: number;
}

/**
 * Host-key verification policy passed through `connect`. Part of the interface
 * contract (not ssh2-private) so an alternate transport can satisfy the same
 * policy later.
 *
 * What every transport must do: accept a host only when the key it presents is a
 * key recorded for it, in the user's known_hosts or in the app's own known-hosts
 * file (hashed names, patterns, `[host]:port` and `@revoked` all evaluated); refuse
 * with `phase: 'hostkey'` a changed key, a revoked key, and a host it cannot
 * verify (a `@cert-authority` line, an unreadable line or file). Nothing is
 * accepted that is not recorded, and the user's known_hosts is never written.
 */
export interface HostKeyPolicy {
  /** Override the user's known_hosts path (defaults to ~/.ssh/known_hosts). Read only. */
  knownHostsPath?: string;
  /**
   * Trust on first use, by the user: a host that NO line names may be offered to
   * the user in main's own dialog with the key's SHA256 fingerprint; only their
   * yes records the key in the app's own file, after which the connection is
   * opened again and checked like any other. `false` refuses an unknown host
   * without asking. Defaults to `true`. Never a silent accept, and it changes
   * nothing for a host that is named: a mismatch, a revocation and an
   * unverifiable entry are refused whatever this is.
   */
  tofu?: boolean;
}

export interface RemoteConnectOptions {
  /** Override the handshake ready timeout (ms). Useful for tests against dead hosts. */
  readyTimeoutMs?: number;
  /** Host-key verification policy (known_hosts path, and whether an unknown host may be offered to the user). */
  hostKeyPolicy?: HostKeyPolicy;
  /** SSH keepalive. Absent: none (the shared host pool always sets it). */
  keepalive?: SshKeepalive;
  /**
   * The already-resolved connection target. The shared host pool resolves
   * `~/.ssh/config` once per host identity and passes the result to every
   * connection it opens, so a later connection cannot land on another host after
   * the config changed. Absent: the transport resolves `spec` itself.
   */
  target?: ResolvedSshTarget;
}

/**
 * Long-lived stdio duplex channel — the RPC transport. `stdin`/`stdout` match the
 * `RpcStream` shape (`{ stdin, stdout }`) so `rpcClient.ts` consumes it untouched:
 * `stdout` emits Node `'data'` (raw `Buffer`), `'end'`, and `'error'` (the RPC
 * decoder's `failAll` depends on `end`/`error`). `stderr` carries the remote
 * command's stderr as raw bytes; the helper launcher drains it and surfaces it to
 * the app so remote errors/panics are not silently dropped (an unread stderr
 * stream can also apply backpressure to the remote process).
 */
export interface DuplexChannel {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /**
   * Force-close the channel (channel-level, never the connection). Optional: the
   * graceful path is ending `stdin` and waiting for `stdout` to close; this is the
   * fallback for a remote command that does not exit on EOF.
   */
  close?(): void;
}

/** Result of a one-shot command. `code` is `null` on signal death. */
export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface ExecOptions {
  /** Force-close the channel and resolve after this many ms (e.g. version probe). */
  timeoutMs?: number;
  /**
   * Called once the server has opened the exec channel, before the command ends.
   * The shared host pool uses it to bound only the channel-open phase, so a dead
   * link is detected without limiting how long a command may run.
   */
  onChannelOpen?: () => void;
}

/**
 * The mechanism-agnostic remote transport. Implemented by `Ssh2Transport`
 * (default). Consumers (`RemoteProvider`, helper launcher, mux bridge) depend
 * only on this surface.
 */
export interface RemoteTransport {
  /** Establish + authenticate. Rejects with `RemoteTransportError` on failure. */
  connect(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): Promise<void>;
  /** Tear down. Idempotent. */
  disconnect(): Promise<void>;
  /**
   * Drop the connection at once, without a graceful close (a link that stopped
   * answering). Idempotent. Optional: a transport without it is disconnected.
   */
  destroy?(): void;
  /** Current transport state. */
  state(): ConnectionState;
  /** Subscribe to state transitions. Returns an unsubscribe function. */
  onStateChange(cb: (state: ConnectionState) => void): () => void;

  /**
   * Run a one-shot command, collecting stdout/stderr separately. Never rejects
   * on a non-zero exit (`code` is returned for the caller to decide); rejects
   * with `RemoteTransportError` when not connected.
   */
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;

  /** Open a long-lived stdio duplex (raw bytes) — the helper RPC and the mux bridge. */
  execStream(command: string): Promise<DuplexChannel>;

  /**
   * Provision files within a SINGLE underlying session (matching today's
   * open-once / end-in-finally). `mkdirp` is tolerant single-level (not `-p`);
   * `exists` never rejects; `uploadExecutable` is put-then-chmod (mode
   * best-effort).
   */
  beginProvision(): Promise<ProvisionSession>;

  /**
   * Stat a remote path over SFTP (the Download capability's byte-source
   * primitive). Missing path resolves `{ exists: false, size: 0, isDir: false,
   * mtime: null }` — it does NOT reject on absence. Rejects with
   * `RemoteTransportError` when not connected or the SFTP channel cannot be
   * opened, matching `beginProvision`'s error mapping.
   */
  stat(remotePath: string): Promise<StatResult>;

  /** Resolve a path on the host, including symlinks, over SFTP. */
  realpath?(remotePath: string): Promise<string>;

  /**
   * Open a byte-exact read stream over SFTP. `start`/`end` are INCLUSIVE byte
   * offsets (`fs.createReadStream` semantics).
   *
   * RANGE CAPABILITY — NON-GOAL: `start`/`end` are deliberately included now
   * for a FUTURE, separately proposed capability (viewing a large remote media
   * file in-app via range-based streaming/seek); retrofitting range support
   * onto this primitive later would be more disruptive than shaping it
   * correctly now, and ssh2's `sftp.createReadStream` supports `{start,end}`
   * natively so it costs nothing today. The Download capability (this issue)
   * NEVER passes a range — it always reads the whole file — and NOTHING else
   * in this repository may pass one or build a range consumer (no streaming
   * UI, no media player, no HTTP range proxy, no renderer-facing range API).
   *
   * Stream errors propagate on the returned Readable's `'error'` event (never
   * swallowed). Rejects with `RemoteTransportError` when not connected or the
   * SFTP channel cannot be opened.
   */
  createReadStream(remotePath: string, opts?: { start?: number; end?: number }): Promise<Readable>;
}

/**
 * A scoped file-provisioning session (one SFTP session for the whole
 * mkdirp+exists+upload sequence). `end()` releases it.
 */
export interface ProvisionSession {
  /** Resolve `true` iff the remote path exists. Never rejects. */
  exists(path: string): Promise<boolean>;
  /** Tolerant single-level mkdir (success if the dir already exists). */
  mkdirp(dir: string): Promise<void>;
  /** Upload a local file then best-effort chmod it to `mode`. */
  uploadExecutable(localPath: string, remotePath: string, mode: number): Promise<void>;
  /** Upload a new executable then atomically rename it over an existing path. */
  replaceExecutable(localPath: string, remotePath: string, mode: number): Promise<void>;
  /** Release the session. Idempotent. */
  end(): void;
}

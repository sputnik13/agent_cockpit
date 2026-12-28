/**
 * Test double for one physical SSH connection behind the shared host pool: a
 * `RemoteTransport` with no network, whose channels are counted so a test can
 * read which connection carries what, refuse opens past a server session limit
 * (the OpenSSH `MaxSessions` refusal), hold a handshake, leave channel opens
 * unanswered (a link that died silently), or drop the whole connection.
 */
import { PassThrough, Readable } from 'node:stream';
import type { ConnectionState, RemoteConnectionSpec, StatResult } from '../types';
import {
  ChannelOpenRefusedError,
  RemoteTransportError,
  type DuplexChannel,
  type ExecOptions,
  type ExecResult,
  type ProvisionSession,
  type RemoteConnectOptions,
  type RemoteTransport,
} from './transportTypes';

export class FakeHostWire implements RemoteTransport {
  private stateValue: ConnectionState = 'disconnected';
  private readonly handlers = new Set<(s: ConnectionState) => void>();
  readonly connectCalls: Array<{ spec: RemoteConnectionSpec; opts: RemoteConnectOptions | undefined }> = [];
  readonly duplexes: DuplexChannel[] = [];
  /** The command of each `execStream`, in order (`duplexes[i]` ran `streamCommands[i]`). */
  readonly streamCommands: string[] = [];
  readonly execs: string[] = [];
  /** Channels open now (all kinds). */
  openChannels = 0;
  /** Refuse an open when this many channels are already open (server `MaxSessions`). */
  sessionLimit = Number.POSITIVE_INFINITY;
  /** The SSH reason code of that refusal (2 = connect failed, what OpenSSH's sshd sends at `MaxSessions`). */
  refuseReason: number | undefined = 2;
  /** Never answer a channel open (the link died without the socket noticing). */
  hang = false;
  /** Open exec channels but never let the command finish. */
  stallExec = false;
  /** Channel opens left unanswered by `hang`. */
  hungOpens = 0;
  /** Pending opens and stalled execs, failed when the connection closes. */
  private readonly pending = new Set<(err: Error) => void>();
  /** Hold the handshake until resolved. */
  gate: Promise<void> | null = null;
  /** Fail the handshake with this error. */
  failWith: Error | null = null;
  disconnectCalls = 0;
  destroyCalls = 0;

  constructor(readonly id: number) {}

  state(): ConnectionState {
    return this.stateValue;
  }

  onStateChange(cb: (state: ConnectionState) => void): () => void {
    this.handlers.add(cb);
    return () => this.handlers.delete(cb);
  }

  private setState(state: ConnectionState): void {
    this.stateValue = state;
    for (const cb of this.handlers) cb(state);
  }

  async connect(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): Promise<void> {
    this.connectCalls.push({ spec, opts });
    this.setState('connecting');
    if (this.gate) await this.gate;
    if (this.failWith) {
      this.setState('failed');
      throw this.failWith;
    }
    this.setState('connected');
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
    this.endAll();
    this.setState('disconnected');
  }

  /** The socket is destroyed: as a drop, but requested. */
  destroy(): void {
    this.destroyCalls += 1;
    this.setState('disconnected');
    this.endAll();
  }

  /**
   * The TCP connection dies. Same order as ssh2: the client's 'close' (our state)
   * first, then every channel on it ends.
   */
  drop(): void {
    this.setState('disconnected');
    this.endAll();
  }

  private endAll(): void {
    const pending = [...this.pending];
    this.pending.clear();
    for (const fail of pending) fail(new RemoteTransportError('SSH client is not connected', '', 'connect'));
    // The remote end of every stream ends (as a closed SSH channel's stdout does).
    for (const d of this.duplexes) {
      const stdout = d.stdout as PassThrough;
      if (!stdout.writableEnded) stdout.end();
    }
  }

  /** A promise that settles only by failing when the connection closes. */
  private never<T>(): Promise<T> {
    return new Promise<T>((_resolve, reject) => {
      this.pending.add(reject);
    });
  }

  private async admit(): Promise<void> {
    if (this.stateValue !== 'connected') {
      throw new RemoteTransportError('SSH client is not connected', '', 'connect');
    }
    if (this.hang) {
      this.hungOpens += 1;
      await this.never();
    }
    if (this.openChannels >= this.sessionLimit) {
      throw new ChannelOpenRefusedError(
        'channel open failed: (SSH) Channel open failure: open failed',
        '',
        this.refuseReason,
      );
    }
    this.openChannels += 1;
  }

  private settle(): void {
    this.openChannels -= 1;
  }

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    await this.admit();
    this.execs.push(command);
    opts?.onChannelOpen?.();
    if (this.stallExec) {
      try {
        await this.never();
      } finally {
        this.settle();
      }
    }
    await Promise.resolve();
    this.settle();
    return { stdout: `ran on ${this.id}`, stderr: '', code: 0 };
  }

  async execStream(command = ''): Promise<DuplexChannel> {
    await this.admit();
    this.streamCommands.push(command);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      this.settle();
    };
    stdout.once('close', end);
    // A remote command that exits on EOF: ending stdin ends stdout.
    stdin.once('finish', () => stdout.end());
    stdout.resume();
    const channel: DuplexChannel = { stdin, stdout, stderr, close: () => void stdout.destroy() };
    this.duplexes.push(channel);
    return channel;
  }

  async beginProvision(): Promise<ProvisionSession> {
    await this.admit();
    let ended = false;
    return {
      exists: async () => true,
      mkdirp: async () => undefined,
      uploadExecutable: async () => undefined,
      replaceExecutable: async () => undefined,
      end: () => {
        if (ended) return;
        ended = true;
        this.settle();
      },
    };
  }

  async stat(): Promise<StatResult> {
    await this.admit();
    await Promise.resolve();
    this.settle();
    return { exists: true, size: 3, isDir: false, mtime: null };
  }

  async createReadStream(): Promise<Readable> {
    await this.admit();
    const stream = Readable.from([Buffer.from('abc')]);
    stream.once('close', () => this.settle());
    return stream;
  }

  /** Long-lived channels open now (streams). */
  longLivedOpen(): number {
    return this.duplexes.filter((d) => !d.stdout.destroyed && !d.stdout.readableEnded).length;
  }
}

/** A factory for the pool that records every physical connection it makes. */
export function fakeWireFactory(configure?: (wire: FakeHostWire) => void): {
  wires: FakeHostWire[];
  createConnection: () => FakeHostWire;
} {
  const wires: FakeHostWire[] = [];
  return {
    wires,
    createConnection: () => {
      const wire = new FakeHostWire(wires.length + 1);
      configure?.(wire);
      wires.push(wire);
      return wire;
    },
  };
}

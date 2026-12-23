/**
 * A session's view in the app (H12): the harness-agnostic session engine (log, queue,
 * pending requests, run status) driving a broker-mode adapter, offered to the app's
 * manager through the same frames the old host process spoke. Nothing here is needed to
 * find, stop or restore the session: the binary and its frame ring live in the helper,
 * and a new view is rebuilt by attaching again. Losing this object changes nothing there;
 * only an explicit `stop` command ends the session.
 */
import { randomUUID } from 'node:crypto';
import { HOST_PROTOCOL, parseCommand, type CommandFrame, type HelloFrame, type HostFrame } from '@shared/agent/hostProtocol';
import type { AgentLogEntry, HarnessId } from '@shared/agent/types';
import type { HarnessAdapter, StartOptions } from './adapter';
import { EventLog } from './log';
import { HostSession } from './session';

export const VIEW_VERSION = 'broker-1';

/** One attached reader of the view, shaped like the manager's `HostConnection`. */
export interface ViewConnection {
  welcome: Extract<HostFrame, { type: 'welcome' }>;
  send(command: CommandFrame): void;
  onFrame(handler: (frame: HostFrame) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

export type ViewConnect =
  | { kind: 'open'; connection: ViewConnection }
  | { kind: 'refused'; reason: 'profile' | 'key' }
  /** This view is over: attach again to the helper for a new one. */
  | { kind: 'gone' };

export interface BrokerHostOptions {
  bindingId: string;
  harness: HarnessId;
  root: string;
  profileHash: string;
  adapter: HarnessAdapter;
  broker: NonNullable<StartOptions['broker']>;
  /** Claude session id to resume, when the helper's session is a resumed one. */
  resume?: string;
  /** The permission mode to apply at start. */
  permissions?: StartOptions['permissions'];
  /** The view ended without the session being stopped (the helper channel was lost, or the binary exited). */
  onViewEnded?: () => void;
  /** The harness reported its own session id (a Codex thread id exists only once the thread has started). */
  onSession?: (sessionId: string) => void;
}

export class BrokerHost {
  readonly session: HostSession;
  private readonly log = new EventLog(randomUUID());
  private readonly clients = new Set<{ deliver: (f: HostFrame) => void; end: () => void }>();
  private sessionId: string | null;
  private stopped = false;
  private stopping = false;

  constructor(private readonly o: BrokerHostOptions) {
    this.sessionId = o.resume ?? null;
    this.session = new HostSession(
      o.adapter,
      (entry) => this.record(entry),
      () => this.finish(),
      this.log,
    );
  }

  /** Start (or reattach) the harness through the helper. Resolves once the session is ready or has ended. */
  start(): Promise<void> {
    return this.session.start(this.o.root, this.o.resume, undefined, this.o.broker, this.o.permissions);
  }

  /** Leave the session as it is in the helper: this view goes, the binary and its waiting requests stay. */
  async detach(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.o.adapter.stop().catch(() => undefined);
    for (const c of [...this.clients]) c.end();
    this.clients.clear();
  }

  /** In-process attach: a welcome, the replay a client behind needs, then every new entry. */
  connect(hello: HelloFrame): ViewConnect {
    if (this.stopped) return { kind: 'gone' };
    if (hello.profileHash !== this.o.profileHash || hello.bindingId !== this.o.bindingId) {
      return { kind: 'refused', reason: hello.profileHash !== this.o.profileHash ? 'profile' : 'key' };
    }
    const early: HostFrame[] = [];
    let handler: ((f: HostFrame) => void) | null = null;
    const closers: Array<() => void> = [];
    let closed = false;
    const client = {
      deliver: (f: HostFrame): void => {
        if (closed) return;
        if (handler) handler(f);
        else early.push(f);
      },
      end: (): void => {
        if (closed) return;
        closed = true;
        this.clients.delete(client);
        for (const c of closers) c();
      },
    };
    const welcome: Extract<HostFrame, { type: 'welcome' }> = {
      type: 'welcome',
      protocol: HOST_PROTOCOL,
      hostVersion: VIEW_VERSION,
      epoch: this.log.epoch,
      harness: this.o.harness,
      sessionId: this.sessionId,
      root: this.o.root,
      status: this.session.status,
      pending: this.log.snapshot().pending,
      headSeq: this.log.head,
    };
    const replay = this.log.since(hello.epoch, hello.lastSeq);
    client.deliver(
      replay.kind === 'events'
        ? { type: 'replay', events: replay.events }
        : { type: 'snapshot', snapshot: replay.snapshot },
    );
    this.clients.add(client);
    return {
      kind: 'open',
      connection: {
        welcome,
        send: (command) => void this.command(client, command),
        onFrame: (h) => {
          handler = h;
          for (const f of early.splice(0)) h(f);
        },
        onClose: (h) => {
          if (closed) h();
          else closers.push(h);
        },
        close: () => client.end(),
      },
    };
  }

  private async command(client: { deliver: (f: HostFrame) => void }, value: unknown): Promise<void> {
    const cmd = parseCommand(value);
    const id = (value as { id?: unknown } | null)?.id;
    if (!cmd) {
      if (Number.isInteger(id)) client.deliver({ type: 'reply', id: id as number, ok: false, error: 'invalid command' });
      return;
    }
    const { id: replyTo, ...command } = cmd;
    if (command.op === 'stop') this.stopping = true;
    const reply = await this.session.handle(command);
    client.deliver({ type: 'reply', id: replyTo, ...reply });
    if (command.op === 'stop' && !reply.ok) {
      // The stop did not happen: the adapter may have detached, so the view is over.
      this.stopping = false;
      this.o.onViewEnded?.();
    }
  }

  private record(entry: AgentLogEntry): void {
    const { event } = entry;
    if (event.type === 'session') {
      if (event.sessionId !== this.sessionId) this.o.onSession?.(event.sessionId);
      this.sessionId = event.sessionId;
    }
    const frame: HostFrame = { type: 'event', ...entry };
    for (const c of this.clients) c.deliver(frame);
    // The harness's end that the user did not ask for: the view is over, the session may not be.
    if (event.type === 'status' && event.state === 'ended' && !this.stopped && !this.stopping) this.o.onViewEnded?.();
  }

  /** The session was stopped on purpose: close every reader. */
  private finish(): void {
    this.stopped = true;
    // After the reply to the stop command, which is written on the next turn of the loop.
    setImmediate(() => {
      for (const c of [...this.clients]) c.end();
      this.clients.clear();
    });
  }
}

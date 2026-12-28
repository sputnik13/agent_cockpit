/**
 * The JSONL client of `pi --mode rpc` over the helper's broker (docs/design/agent-pane-controls.md "Adapter: commands and
 * events"). Hand-written: one JSON object per line, split on LF only (the broker splits Pi's stdout on LF and sends
 * each line as one frame).
 *
 * - Fifteen command types and no others (`PI_COMMANDS`), checked in {@link PiRpc.send}, the one place a line is written.
 * - Every command carries an id with this view's nonce; an answer with another nonce (an earlier view's, or one this
 *   view did not send) is ignored. The broker sends an answer to the view that is attached only and never stores it.
 * - A command with no answer in time fails; so does every command in flight when the view ends.
 */
import type { BrokerAttach, BrokerClient } from '../broker';

/**
 * What the adapter may send to Pi. Anything else is refused before it is written. Each one was added on purpose
 * (docs/design/agent-harness-inventory.md "Pi vs the cockpit invariants"):
 *
 * - `get_available_models`, `set_model`: the model picker. Over RPC Pi changes the model of this session only (it
 *   records the change in the session, never in the user's settings); a model is one Pi already lists as usable.
 * - `set_thinking_level`: the thinking picker and a typed `/thinking`. Session only, like `set_model` (RPC passes no
 *   `persist`); Pi clamps a level the model does not take.
 * - `get_commands`: read only; the extension commands, prompt templates and skills the `/` list offers.
 * - `compact`: compact now (a model call), only while no run streams; never `set_auto_compaction` (a settings write).
 * - `steer`: Send now, a message into the running turn.
 * - `get_session_stats`: read only (it writes nothing); the context meter and the cost after each settled run.
 * - `bash`, `abort_bash`: the user's own `!command` typed in the composer and confirmed in the pane, and stopping it
 *   (docs/design/agent-pane-controls.md "Shell escape"). Pi runs it in the session's directory with no sandbox and
 *   whatever tool level the session has, so the adapter refuses it at the read-only level and while a run goes; the
 *   command text is only ever the user's, never a model's or the transcript's.
 */
export const PI_COMMANDS = [
  'prompt',
  'steer',
  'abort',
  'clear_queue',
  'get_state',
  'set_session_name',
  'get_available_models',
  'set_model',
  'set_thinking_level',
  'get_commands',
  'compact',
  'extension_ui_response',
  'get_session_stats',
  'bash',
  'abort_bash',
] as const;
export type PiCommand = (typeof PI_COMMANDS)[number];

/** Pi's answer to one command. `data` is Pi's own and is never logged. */
export interface PiResponse {
  success: boolean;
  data?: unknown;
  error?: string;
}

/** A line transport to Pi: the broker's view of the running process. */
export interface PiTransport {
  readonly attached: Promise<void>;
  write(line: string): void;
  onLine(handler: (line: string) => void): void;
  /** The view ended: Pi exited (`exited`), or the view was lost or closed. Called once. */
  onExit(handler: (why: { exited: boolean; detail: string }) => void): void;
  close(): Promise<void>;
}

/**
 * A view of the Pi process a helper broker runs. Frames and direct lines both reach `onLine`; `exit N`, a lost
 * channel, a refused attach or a desync (a gap, or this client dropped) end the view. The manager attaches again from
 * what the helper holds, so a gap is a new view with history read again.
 */
export function brokerPiTransport(client: BrokerClient, id: string, from: number): PiTransport {
  let attach: BrokerAttach | undefined;
  let ended: { exited: boolean; detail: string } | null = null;
  let detached = false;
  const early: string[] = [];
  const lineHandlers: Array<(line: string) => void> = [];
  const exitHandlers: Array<(why: { exited: boolean; detail: string }) => void> = [];
  const finish = (why: { exited: boolean; detail: string }): void => {
    if (ended) return;
    ended = why;
    for (const h of exitHandlers) h(why);
  };
  const lose = (detail: string): void => {
    detached = true;
    attach?.close();
    finish({ exited: false, detail });
  };
  const attached = client
    .attach(id, from, {
      onEvent: (e) => {
        if (e.type === 'frame' || e.type === 'direct') {
          if (!ended && !detached) for (const h of lineHandlers) h(e.line);
        } else if (e.type === 'exit') finish({ exited: true, detail: `pi exited (${e.code})` });
        else if (e.type === 'gap') lose('the broker dropped output this client had not read');
        else if (e.type === 'input-full') lose('the broker dropped this client: its input was not being read');
      },
      onClose: (reason) => {
        if (!detached) lose(reason ?? 'the connection to the helper was lost');
        else finish({ exited: false, detail: 'detached from the helper' });
      },
    })
    .then((a) => {
      attach = a;
      if (detached) return a.close();
      for (const l of early.splice(0)) a.send(l);
    })
    .catch((e: unknown) => {
      finish({ exited: false, detail: `could not attach to the helper: ${e instanceof Error ? e.message : String(e)}` });
      throw e;
    });
  attached.catch(() => undefined);
  return {
    attached,
    write: (line) => {
      if (ended || detached) throw new Error('the Pi session is not attached');
      if (!attach) return void early.push(line);
      try {
        attach.send(line);
      } catch (e) {
        lose(e instanceof Error ? e.message : String(e));
        throw e;
      }
    },
    onLine: (h) => void lineHandlers.push(h),
    onExit: (h) => {
      if (ended) h(ended);
      else exitHandlers.push(h);
    },
    close: async () => {
      if (detached) return;
      detached = true;
      attach?.close();
      finish({ exited: false, detail: 'detached from the helper' });
    },
  };
}

export const PI_COMMAND_TIMEOUT_MS = 15_000;

export class PiRpc {
  private n = 0;
  private readonly pending = new Map<string, { resolve: (r: PiResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly eventHandlers: Array<(record: Record<string, unknown>) => void> = [];
  private closed: Error | null = null;

  constructor(
    private readonly transport: PiTransport,
    /** This view's nonce: the prefix of every command id it sends. */
    readonly nonce: string,
    private readonly timeoutMs = PI_COMMAND_TIMEOUT_MS,
  ) {
    transport.onLine((line) => this.line(line));
    transport.onExit((why) => this.fail(new Error(why.detail)));
  }

  /** Session events and extension UI requests (every record that is not an answer). */
  onEvent(handler: (record: Record<string, unknown>) => void): void {
    this.eventHandlers.push(handler);
  }

  /** Send a command and wait for its answer. `sent` is told the command's id once its line is written. */
  request(
    type: Exclude<PiCommand, 'extension_ui_response'>,
    fields: Record<string, unknown> = {},
    timeoutMs = this.timeoutMs,
    sent?: (id: string) => void,
  ): Promise<PiResponse> {
    if (this.closed) return Promise.reject(this.closed);
    const id = `${this.nonce}-${(this.n += 1)}`;
    return new Promise<PiResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi did not answer ${type}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ ...fields, type, id });
        sent?.(id);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** The answer to an extension dialog: Pi sends nothing back for it. */
  respond(fields: { id: string; value?: string; confirmed?: boolean; cancelled?: true }): void {
    this.send({ ...fields, type: 'extension_ui_response' });
  }

  /** The one place a line is written: a command outside the allowlist is refused. */
  private send(record: { type: string } & Record<string, unknown>): void {
    if (!(PI_COMMANDS as readonly string[]).includes(record.type)) throw new Error(`the Pi adapter does not send ${record.type}`);
    this.transport.write(JSON.stringify(record));
  }

  private line(line: string): void {
    let record: unknown;
    try {
      record = JSON.parse(line.endsWith('\r') ? line.slice(0, -1) : line);
    } catch {
      return; // not a record: dropped, and never logged
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) return;
    const r = record as Record<string, unknown>;
    if (r['type'] === 'response') {
      const id = r['id'];
      // An answer to another view's command, or to none: ignored.
      if (typeof id !== 'string' || !id.startsWith(`${this.nonce}-`)) return;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve({
        success: r['success'] === true,
        ...('data' in r ? { data: r['data'] } : {}),
        ...(typeof r['error'] === 'string' ? { error: r['error'] } : {}),
      });
      return;
    }
    for (const h of this.eventHandlers) h(r);
  }

  private fail(err: Error): void {
    this.closed ??= err;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }
}

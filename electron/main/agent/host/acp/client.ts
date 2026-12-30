/**
 * The cockpit's ACP client: JSON-RPC 2.0, one message per line, over the broker's view of `agy acp` or `grok agent stdio`
 * (docs/design/agent-pane-controls.md "Adapter: methods and events"). Hand-written; no dependency.
 *
 * - One write site ({@link AcpClient.write}). A request or notification outside the harness's table (`AcpHarnessTable`;
 *   named by the caller) is refused there; an answer is written only to a request the harness made of this view and
 *   that this view has not answered yet (first answer wins), and a result only to a request of a method in the row's
 *   `agentRequests` (any other is answered only with an error). Every line carries `"jsonrpc":"2.0"`.
 * - Every request id carries this view's nonce; an answer to another id (an earlier view's, or one this view did not
 *   send) is ignored.
 * - A request with no answer in time fails (a prompt has no time limit: its answer is the turn's end); every request
 *   in flight fails when the view ends.
 * - Nothing a line holds is logged: not an answer, not an unknown update, not an elicitation's text.
 */
import {
  type AcpHarnessTable,
  AcpError,
  type AcpMessage,
  type JsonRpcId,
} from './protocol';
import type { AcpTransport, AcpViewEnd } from './transport';

export const ACP_REQUEST_TIMEOUT_MS = 60_000;

/** A request agy did not answer in time: what agy did with it is not known (unlike a refusal, an `AcpError`). */
export class AcpTimeoutError extends Error {}
/** How many of agy's requests this view remembers as waiting for an answer from it. */
const ASKED_MAX = 1000;

export interface AcpHandlers {
  /** A notification: agy's `session/update`, or one of the proxy's frames. `seq`: the ring frame's number, null for a direct line. */
  notification(method: string, params: unknown, seq: number | null): void;
  /** A request agy makes of this view. The adapter answers it with {@link AcpClient.respond} or {@link AcpClient.respondError}. */
  request(id: JsonRpcId, method: string, params: unknown, seq: number | null): void;
  /** A line that is not JSON-RPC: the broker's own records (`{"type":"broker_exit",...}`), or null when unreadable. */
  record(record: Record<string, unknown> | null): void;
  gap(firstSeq: number): void;
  exit(why: AcpViewEnd): void;
}

const idKey = (id: JsonRpcId): string => JSON.stringify(id);

/**
 * `session/set_config_option` only as `{sessionId, configId, value}` with a config id of `AGY_CONFIG_IDS`: never
 * `mode`, which changes agy's permission mode with no `current_mode_update` [P, CP fake]. The helper refuses the same.
 */
function checkConfigParams(params: unknown, table: AcpHarnessTable): void {
  const p = asRecord(params);
  const keys = p ? Object.keys(p).sort().join(',') : '';
  if (!p || keys !== 'configId,sessionId,value' || typeof p['configId'] !== 'string' || !table.configIds.includes(p['configId']) || typeof p['value'] !== 'string' || typeof p['sessionId'] !== 'string') {
    throw new Error(table.label === undefined ? 'the Antigravity adapter sets only the model and the thinking level' : `the ${table.label} adapter sets only ${table.configIds.length === 1 ? `the ${table.configIds[0]}` : table.configIds.join(' and ')}`);
  }
}

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** A request of the row's `paramKeys`: exactly those keys, each a string (the helper refuses the same). */
function checkKeyedParams(method: string, params: unknown, keys: readonly string[], label: string): void {
  const p = asRecord(params);
  const ok = p !== null && Object.keys(p).sort().join(',') === [...keys].sort().join(',') && keys.every((k) => typeof p[k] === 'string');
  if (!ok) throw new Error(`the ${label} adapter sends ${method} only with ${keys.join(', ')}`);
}

/** `session/cancel` of a row with `cancelMeta`: exactly `{sessionId, _meta: {cancelSubagents: boolean}}`. */
function checkCancelMeta(params: unknown, label: string): void {
  const p = asRecord(params);
  const meta = asRecord(p?.['_meta']);
  const ok =
    p !== null &&
    Object.keys(p).sort().join(',') === '_meta,sessionId' &&
    typeof p['sessionId'] === 'string' &&
    meta !== null &&
    Object.keys(meta).join(',') === 'cancelSubagents' &&
    typeof meta['cancelSubagents'] === 'boolean';
  if (!ok) throw new Error(`the ${label} adapter cancels only with _meta.cancelSubagents set`);
}
const isId = (v: unknown): v is JsonRpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));

export class AcpClient {
  private n = 0;
  private readonly waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
  /** The harness's requests to this view that it has not answered yet: their method, by id. */
  private readonly asked = new Map<string, string>();
  private closed: Error | null = null;

  constructor(
    private readonly transport: AcpTransport,
    /** This view's nonce: the prefix of every request id it sends. */
    readonly nonce: string,
    private readonly handlers: AcpHandlers,
    private readonly timeoutMs = ACP_REQUEST_TIMEOUT_MS,
    /** What this harness may send: its row of the per-harness tables. Required: no caller gets a harness's allowlist by omission. */
    private readonly table: AcpHarnessTable,
  ) {
    transport.onLine((l) => {
      try {
        this.line(l.line, l.kind === 'frame' ? l.seq : null);
      } catch {
        // A handler that threw must not take the view down; the line is not logged.
        handlers.record(null);
      }
    });
    transport.onGap((firstSeq) => handlers.gap(firstSeq));
    transport.onExit((why) => {
      this.fail(new Error(why.detail));
      handlers.exit(why);
    });
  }

  private get label(): string {
    return this.table.label ?? 'Antigravity';
  }

  /** Whether `id` is one of this view's request ids. */
  isOwn(id: unknown): boolean {
    return typeof id === 'string' && id.startsWith(`${this.nonce}-`);
  }

  /**
   * Send a request and wait for its answer. `timeoutMs` null: no time limit (a `session/prompt`, answered when its
   * turn ends). The id is returned through `onId` before anything is written, so a frame naming it is recognised.
   * `onSettled` runs synchronously when the request settles (its answer line is handled, it times out, it could not be
   * written or the view ended), before the next line of the same chunk is handled: what the answer means is known in
   * stream order, not a microtask later. A request answered with a result passes it as the second argument.
   */
  request<T = unknown>(
    method: string,
    params: unknown,
    opts: { timeoutMs?: number | null; onId?: (id: string) => void; onSettled?: (err: Error | null, result?: unknown) => void } = {},
  ): Promise<T> {
    if (this.closed) {
      opts.onSettled?.(this.closed);
      return Promise.reject(this.closed);
    }
    const id = `${this.nonce}-${(this.n += 1)}`;
    opts.onId?.(id);
    const limit = opts.timeoutMs === undefined ? this.timeoutMs : opts.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const entry: { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout } = {
        resolve: (v) => {
          opts.onSettled?.(null, v);
          resolve(v as T);
        },
        reject: (e) => {
          opts.onSettled?.(e);
          reject(e);
        },
      };
      if (limit !== null) {
        entry.timer = setTimeout(() => {
          this.waiting.delete(idKey(id));
          entry.reject(new AcpTimeoutError(`${this.table.short ?? 'agy'} did not answer ${method}`));
        }, limit);
        entry.timer.unref?.();
      }
      this.waiting.set(idKey(id), entry);
      try {
        this.write({ id, method, params });
      } catch (e) {
        if (entry.timer) clearTimeout(entry.timer);
        this.waiting.delete(idKey(id));
        entry.reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  /** The answer to agy's request `id`. Refused for an id agy did not ask this view, or one already answered. */
  respond(id: JsonRpcId, result: unknown): void {
    this.answer(id, { result });
  }

  respondError(id: JsonRpcId, code: number, message: string): void {
    this.answer(id, { error: { code, message } });
  }

  /** agy's request `id` still waits for this view's answer. */
  waitsFor(id: JsonRpcId): boolean {
    return this.asked.has(idKey(id));
  }

  close(): Promise<void> {
    this.fail(new Error('detached from the helper'));
    return this.transport.close();
  }

  private answer(id: JsonRpcId, body: { result?: unknown; error?: unknown }): void {
    const key = idKey(id);
    const method = this.asked.get(key);
    if (method === undefined) throw new Error('that request is not waiting for an answer from this view');
    // A result only to a request the row lists: grok's `fs/*` or `terminal/*` request (a capability the cockpit
    // never offers) can be refused, never served.
    if (body.result !== undefined && !this.table.agentRequests.includes(method)) throw new Error(`the ${this.label} adapter does not answer ${method}`);
    this.write({ id, ...body });
    this.asked.delete(key);
  }

  /** The one place a line is written. */
  private write(msg: { id?: JsonRpcId; method?: string; params?: unknown; result?: unknown; error?: unknown }): void {
    if (this.closed) throw this.closed;
    if (msg.method !== undefined) {
      const allowed = msg.id !== undefined ? this.table.requests : this.table.notifications;
      if (!allowed.includes(msg.method)) throw new Error(`the ${this.label} adapter does not send ${msg.method}`);
      if (msg.method === 'session/set_config_option') checkConfigParams(msg.params, this.table);
      const keyed = this.table.paramKeys;
      if (msg.id !== undefined && keyed && Object.prototype.hasOwnProperty.call(keyed, msg.method)) checkKeyedParams(msg.method, msg.params, keyed[msg.method]!, this.label);
      if (msg.id === undefined && msg.method === 'session/cancel' && this.table.cancelMeta) checkCancelMeta(msg.params, this.label);
    } else if (msg.id === undefined || (msg.result === undefined) === (msg.error === undefined)) {
      throw new Error('not a JSON-RPC message');
    }
    // The JSON-RPC keys, picked one by one: nothing else a caller's object carries (a cast, a spread) is ever sent,
    // and `jsonrpc` is always this client's own. A request or notification carries no result or error, an answer no
    // method or params.
    const line: Record<string, unknown> = { jsonrpc: '2.0' };
    if (msg.id !== undefined) line['id'] = msg.id;
    if (msg.method !== undefined) {
      line['method'] = msg.method;
      if (msg.params !== undefined) line['params'] = msg.params;
    } else if (msg.result !== undefined) line['result'] = msg.result;
    else line['error'] = msg.error;
    this.transport.write(JSON.stringify(line));
  }

  private line(line: string, seq: number | null): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.endsWith('\r') ? line.slice(0, -1) : line);
    } catch {
      return this.handlers.record(null);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return this.handlers.record(null);
    const m = parsed as AcpMessage & Record<string, unknown>;
    if (typeof m.method === 'string') {
      if (m.id === undefined || m.id === null) return this.handlers.notification(m.method, m.params, seq);
      if (!isId(m.id)) return this.handlers.record(null);
      const key = idKey(m.id);
      if (!this.asked.has(key)) {
        if (this.asked.size >= ASKED_MAX) this.asked.delete(this.asked.keys().next().value!);
        this.asked.set(key, m.method);
      }
      return this.handlers.request(m.id, m.method, m.params, seq);
    }
    if (m.id !== undefined && m.id !== null && ('result' in m || 'error' in m)) {
      if (!isId(m.id)) return;
      const w = this.waiting.get(idKey(m.id));
      if (!w) return; // another view's answer, or one to nothing this view waits for
      this.waiting.delete(idKey(m.id));
      if (w.timer) clearTimeout(w.timer);
      if (m.error) w.reject(new AcpError(typeof m.error.code === 'number' ? m.error.code : undefined, typeof m.error.message === 'string' ? m.error.message : `${this.table.short ?? 'agy'} refused the request`, m.error.data));
      else w.resolve(m.result);
      return;
    }
    this.handlers.record(m);
  }

  private fail(err: Error): void {
    this.closed ??= err;
    for (const [key, w] of this.waiting) {
      if (w.timer) clearTimeout(w.timer);
      this.waiting.delete(key);
      w.reject(err);
    }
  }
}

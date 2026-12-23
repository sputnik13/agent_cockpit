/**
 * JSON-RPC (newline-delimited, no `jsonrpc` field) over a `codex app-server`
 * child's stdio. The child's stderr is discarded: it can carry content.
 */
import { createInterface } from 'node:readline';
import { spawnGroup, STOP_TIMES, stopGroup } from '../processGroup';
import type { RequestId, RpcMessage } from './protocol';

export interface CodexTransport {
  write(line: string): void;
  onLine(handler: (line: string) => void): void;
  onExit(handler: (detail: string) => void): void;
  /** Close stdin (app-server exits on EOF), then end its process group. */
  close(): Promise<void>;
  /** Leader of the child's process group. */
  pid?: number;
}

export type SpawnCodex = (args: string[], cwd: string) => CodexTransport;


export const spawnCodex: SpawnCodex = (args, cwd) => {
  const child = spawnGroup('codex', args, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let exit: string | null = null;
  const handlers: Array<(detail: string) => void> = [];
  const finish = (detail: string): void => {
    if (exit !== null) return;
    exit = detail;
    for (const h of handlers) h(detail);
  };
  child.on('error', (err) => finish(`could not start codex: ${err.message}`));
  child.on('exit', (code, signal) => finish(`codex app-server exited (${signal ?? code})`));
  child.stdin!.on('error', () => {});
  const lines = createInterface({ input: child.stdout! });
  let closing: Promise<void> | null = null;
  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    write: (line) => {
      if (exit === null && child.stdin!.writable) child.stdin!.write(`${line}\n`);
    },
    onLine: (h) => void lines.on('line', h),
    onExit: (h) => {
      if (exit !== null) h(exit);
      else handlers.push(h);
    },
    // Also after the leader has exited: the rest of its group must go too.
    close: () => (closing ??= stopGroup(child, STOP_TIMES.codex)),
  };
};

export interface RpcHandlers {
  notification(method: string, params: unknown): void;
  request(id: RequestId, method: string, params: unknown): void;
  exit(detail: string): void;
  /** A message a handler could not process (drifted or malformed). */
  malformed(what: string): void;
}

const REQUEST_TIMEOUT_MS = 60_000;

/**
 * A request codex never answered: its reply timed out, or the app-server went away first. What it asked for may have
 * been done; an error codex answered with is a plain `Error` (it refused).
 */
export class CodexNoAnswer extends Error {}

export class CodexRpc {
  private nextId = 0;
  private readonly waiting = new Map<RequestId, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private closed = false;
  /** The app-server went away (why): every later request fails at once. */
  private exited: string | null = null;

  constructor(
    private readonly transport: CodexTransport,
    handlers: RpcHandlers,
  ) {
    const dispatch = (line: string): void => {
      const msg = JSON.parse(line) as RpcMessage;
      if (msg.method !== undefined) {
        if (msg.id === undefined) return handlers.notification(msg.method, msg.params);
        try {
          handlers.request(msg.id, msg.method, msg.params);
        } catch (err) {
          // Codex waits for a reply: one is always sent.
          this.respondError(msg.id, -32603, 'Agent Cockpit could not process this request');
          throw err;
        }
        return;
      }
      const w = msg.id === undefined ? undefined : this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id!);
      if (msg.error) w.reject(new Error(msg.error.message ?? 'codex request failed'));
      else w.resolve(msg.result);
    };
    transport.onLine((line) => {
      // Nothing a message holds may take the host down.
      try {
        dispatch(line);
      } catch {
        let method = 'unreadable';
        try {
          const m = (JSON.parse(line) as RpcMessage | null)?.method;
          if (typeof m === 'string') method = m;
        } catch {
          /* not JSON */
        }
        handlers.malformed(method);
      }
    });
    transport.onExit((detail) => {
      this.exited = detail;
      for (const w of this.waiting.values()) w.reject(new CodexNoAnswer(detail));
      this.waiting.clear();
      if (!this.closed) handlers.exit(detail);
    });
  }

  /** `timeoutMs`: how long to wait for the answer (60 s by default). */
  request<T = unknown>(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    const id = (this.nextId += 1);
    return new Promise<T>((resolve, reject) => {
      if (this.exited !== null) return reject(new CodexNoAnswer(this.exited));
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new CodexNoAnswer(`codex did not answer ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.transport.write(JSON.stringify({ id, method, params }));
    });
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'agent_cockpit', title: 'Agent Cockpit', version: '0' },
      capabilities: { experimentalApi: true },
    });
    this.transport.write(JSON.stringify({ method: 'initialized' }));
  }

  respond(id: RequestId, result: unknown): void {
    this.transport.write(JSON.stringify({ id, result }));
  }

  respondError(id: RequestId, code: number, message: string): void {
    this.transport.write(JSON.stringify({ id, error: { code, message } }));
  }

  get pid(): number | undefined {
    return this.transport.pid;
  }

  close(): Promise<void> {
    this.closed = true;
    return this.transport.close();
  }
}

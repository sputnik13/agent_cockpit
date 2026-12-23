/**
 * TEST SUPPORT ONLY (imported by provider tests, never by app code): a stand-in for one cockpit-mux daemon shared by
 * every channel opened to it, as the daemon of one mux home is. It counts launches, records request methods, answers
 * `session.topology` with an empty topology and everything else with `{}` (recording each request's project, and holding
 * one reply or pushing an event on demand), and on `mux.shutdown` either refuses
 * (`refuseShutdown`) or stops: it replies, then ends every channel it has.
 *
 * Panes are modeled just enough for a terminal manager to open, detach and find them again: `session.create` makes a
 * pane in the request's project, `session.attach`/`session.detach` mark it attached or not, and `session.list` lists
 * the request's project's panes only (the daemon's per-project namespace). Output is always empty.
 */
import { PassThrough } from 'node:stream';
import { decode, encode } from '@msgpack/msgpack';
import type { DuplexChannel } from './transportTypes';

export interface FakeMuxDaemon {
  running: boolean;
  launches: number;
  /** connectExisting() calls (a probe that never starts the daemon). */
  probes: number;
  /** Every request method the daemon received, in order. */
  methods: string[];
  /** Every request the daemon received, in order, with the project it named (absent: none). */
  requests: Array<{ method: string; projectId: string | undefined }>;
  /** The daemon answers mux.shutdown with this error instead of stopping (live sessions). */
  refuseShutdown: string | null;
  channels: Set<DuplexChannel>;
  /** Start the daemon when none runs (counted), then connect. */
  launch(): Promise<DuplexChannel>;
  /** Connect only when it runs; never starts it. */
  connectExisting(): Promise<DuplexChannel | null>;
  /** The channel drops while the daemon keeps running (a bridge or socket failure). */
  dropChannels(): void;
  /** Channels still open from both ends (a client's end() shows here before its 'finish' event). */
  openChannels(): number;
  /** Hold the next launch (after the daemon started) until the returned function is called. */
  gateNextLaunch(): () => void;
  /** Hold the reply to the next request of `method` until the returned function is called. */
  holdNextReply(method: string): () => void;
  /** Push an event frame (e.g. `session.stolen`) on every open channel. */
  emit(event: Record<string, unknown>): void;
  /** Panes created on the daemon, by session id (they outlive every channel, as the daemon's do). */
  panes: Map<string, FakeMuxPane>;
}

export interface FakeMuxPane {
  projectId: string | undefined;
  key: string;
  sessionId: string;
  paneId: string;
  attached: boolean;
}

function frame(value: unknown): Buffer {
  const payload = encode(value);
  const out = Buffer.alloc(4 + payload.byteLength);
  out.writeUInt32BE(payload.byteLength, 0);
  Buffer.from(payload).copy(out, 4);
  return out;
}

export function fakeMuxDaemon(): FakeMuxDaemon {
  let gate: Promise<void> | null = null;
  let nextPane = 1;
  const answer = (method: string, projectId: string | undefined, params: Record<string, unknown>): unknown => {
    switch (method) {
      case 'session.topology':
        return { sessions: [], revision: 1 };
      case 'session.create': {
        const n = nextPane++;
        const pane: FakeMuxPane = {
          projectId,
          key: String(params['key'] ?? ''),
          sessionId: `session-${n}`,
          paneId: `pane-${n}`,
          attached: false,
        };
        daemon.panes.set(pane.sessionId, pane);
        return { session_id: pane.sessionId, pane_id: pane.paneId };
      }
      case 'session.attach':
      case 'session.detach': {
        const pane = daemon.panes.get(String(params['session_id']));
        if (pane && pane.projectId === projectId) pane.attached = method === 'session.attach';
        return method === 'session.attach' ? { seed: new Uint8Array(0), resume_sequence: 1 } : {};
      }
      case 'session.list':
        return {
          sessions: [...daemon.panes.values()]
            .filter((pane) => pane.projectId === projectId)
            .map((pane) => ({
              session_id: pane.sessionId,
              pane_id: pane.paneId,
              key: pane.key,
              exited: false,
              broadcast: false,
              pinned: false,
            })),
        };
      default:
        return {};
    }
  };
  const heldReplies = new Map<string, Promise<void>>();
  const connect = (): DuplexChannel => {
    const channel: DuplexChannel = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
    daemon.channels.add(channel);
    let buffered = Buffer.alloc(0);
    (channel.stdin as PassThrough).on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.byteLength >= 4) {
        const size = buffered.readUInt32BE(0);
        if (buffered.byteLength < 4 + size) return;
        const request = decode(buffered.subarray(4, 4 + size)) as {
          id?: number;
          method?: string;
          project_id?: string;
          data?: Uint8Array;
        };
        buffered = buffered.subarray(4 + size);
        if (request.id === undefined || !request.method) continue;
        daemon.methods.push(request.method);
        daemon.requests.push({ method: request.method, projectId: request.project_id });
        const out = channel.stdout as PassThrough;
        const held = heldReplies.get(request.method);
        if (held) {
          heldReplies.delete(request.method);
          const id = request.id;
          void held.then(() => {
            if (!out.writableEnded) out.write(frame({ id, data: encode({}) }));
          });
          continue;
        }
        // A dropped channel answers nothing more (its client sees the end).
        if (out.writableEnded) continue;
        if (request.method === 'mux.shutdown') {
          if (daemon.refuseShutdown) {
            out.write(frame({ id: request.id, error: daemon.refuseShutdown }));
            continue;
          }
          out.write(frame({ id: request.id, data: encode({}) }));
          // The daemon stops: every client channel it has now ends (a later launch is a new daemon).
          daemon.running = false;
          const stopping = [...daemon.channels];
          daemon.channels.clear();
          setImmediate(() => {
            for (const c of stopping) (c.stdout as PassThrough).end();
          });
          continue;
        }
        const params = (request.data ? decode(request.data) : {}) as Record<string, unknown>;
        out.write(frame({ id: request.id, data: encode(answer(request.method, request.project_id, params)) }));
      }
    });
    channel.stdin.on('finish', () => daemon.channels.delete(channel));
    return channel;
  };
  const daemon: FakeMuxDaemon = {
    running: false,
    launches: 0,
    probes: 0,
    methods: [],
    requests: [],
    refuseShutdown: null,
    panes: new Map(),
    channels: new Set(),
    async launch() {
      if (!daemon.running) {
        daemon.running = true;
        daemon.launches += 1;
      }
      const held = gate;
      gate = null;
      if (held) await held;
      return connect();
    },
    async connectExisting() {
      daemon.probes += 1;
      return daemon.running ? connect() : null;
    },
    dropChannels() {
      const dropping = [...daemon.channels];
      daemon.channels.clear();
      for (const c of dropping) (c.stdout as PassThrough).end();
    },
    openChannels() {
      return [...daemon.channels].filter((c) => !c.stdin.writableEnded && !c.stdout.readableEnded).length;
    },
    holdNextReply(method) {
      let open = (): void => undefined;
      heldReplies.set(
        method,
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      );
      return () => open();
    },
    emit(event) {
      for (const c of daemon.channels) {
        const out = c.stdout as PassThrough;
        if (!out.writableEnded) out.write(frame(event));
      }
    },
    gateNextLaunch() {
      let open = (): void => undefined;
      gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return open;
    },
  };
  return daemon;
}

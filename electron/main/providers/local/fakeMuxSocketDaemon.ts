/**
 * TEST SUPPORT ONLY (imported by tests, never by app code): a stand-in for this profile's cockpit-mux daemon, spoken
 * to over the real length-prefixed MessagePack framing, either on an in-memory channel (`channel()`) or on a real
 * Unix socket at a throwaway mux home (`listen(home)`, the path `localMuxSocketPath` gives).
 *
 * Panes are per project: `session.create`/`window.new`/`pane.split` store the `resume_spec` they are sent,
 * `session.topology` (per project) returns it, a project-less `session.list` lists every project's sessions with
 * their project (the daemon's discovery operation), `session.destroy` removes one. `pane.respawn` with an empty
 * command answers as a daemon of the given vintage does (`respawn`); `mux.upgrade` is recorded and turns the daemon
 * into a current one, keeping every pane (a live handoff). As the real daemon, a client must send the protocol hello
 * (`{protocol: 1}`) first: a request before it closes the connection unanswered. Knobs model a daemon that answers but
 * cannot be read: an error, a reply that never comes, a reply of another shape.
 *
 * `mux.shutdown` answers as the real daemon: refused while a live pane remains ("mux shutdown refused while live
 * sessions exist"), else accepted, after which the daemon stops listening (its socket is gone) and ends its clients.
 * A handoff is NOT refused for a daemon without panes unless the test says so (`fail`), which is where the real daemon
 * differs: it answers "mux handoff requires at least one live pane".
 */
import { createServer, type Server, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { decode, encode } from '@msgpack/msgpack';
import { localMuxSocketPath } from './mux';
import type { DuplexChannel } from '../remote/transportTypes';

export interface FakeMuxSocketPane {
  projectId: string;
  sessionId: string;
  paneId: string;
  key: string;
  spec?: Uint8Array;
  exited: boolean;
  kind: 'terminal' | 'agent';
}

type Answer = unknown | 'hang';

export function fakeMuxSocketDaemon() {
  const panes = new Map<string, FakeMuxSocketPane>();
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  let seq = 0;
  const daemon = {
    panes,
    requests: [] as Array<{ method: string; projectId: string | undefined }>,
    /** How `pane.respawn` with an empty command answers: current daemon, a daemon older than it, or nonsense. */
    respawn: 'current' as 'current' | 'old' | 'accepts',
    /** The reply to this method never comes. */
    hang: null as string | null,
    /** This method answers with this error. */
    fail: null as { method: string; error: string } | null,
    /** This method answers with this value instead. */
    reply: null as { method: string; value: unknown } | null,
    /** The listing leaves out each session's project. */
    omitProjectIds: false,
    /** Every `mux.upgrade` asked, with its parameters. */
    upgrades: [] as Array<Record<string, unknown>>,
    /** Called as a `mux.upgrade` arrives, before it is answered. */
    onUpgrade: null as (() => void) | null,
    /** Called when an accepted `mux.shutdown` stopped the listeners, before it is answered. */
    onShutdown: null as (() => void) | null,
    /** An accepted `mux.shutdown` stopped this daemon. */
    stopped: false,
    /** The answer to an accepted `mux.shutdown` never arrives: the clients are dropped as the daemon stops. */
    dropShutdownAnswer: false,

    /** Put a pane straight into the daemon (as if another client created it). */
    put(pane: Omit<FakeMuxSocketPane, 'sessionId' | 'paneId'> & Partial<Pick<FakeMuxSocketPane, 'sessionId' | 'paneId'>>): FakeMuxSocketPane {
      seq += 1;
      const full = { sessionId: `session-${seq}`, paneId: `pane-${seq}`, ...pane };
      panes.set(full.sessionId, full);
      return full;
    },

    handle(method: string, projectId: string | undefined, data: Record<string, unknown>): Answer {
      daemon.requests.push({ method, projectId });
      if (daemon.hang === method) return 'hang';
      if (daemon.fail?.method === method) throw new Error(daemon.fail.error);
      if (daemon.reply?.method === method) return daemon.reply.value;
      const project = projectId ?? 'standalone';
      switch (method) {
        case 'session.create':
        case 'window.new':
        case 'pane.split': {
          const pane = daemon.put({
            projectId: project,
            key: String(data['key'] ?? ''),
            // A daemon older than the resume spec accepts it and keeps nothing.
            ...(data['resume_spec'] instanceof Uint8Array && daemon.respawn !== 'old' ? { spec: data['resume_spec'] } : {}),
            exited: false,
            kind: 'terminal',
          });
          return { session_id: pane.sessionId, pane_id: pane.paneId };
        }
        case 'session.list':
          return {
            sessions: [...panes.values()]
              .filter((p) => projectId === undefined || p.projectId === projectId)
              .map((p) => ({
                session_id: p.sessionId,
                pane_id: p.paneId,
                ...(daemon.omitProjectIds ? {} : { project_id: p.projectId }),
                key: p.key,
                exited: p.exited,
                broadcast: false,
                pinned: false,
                kind: p.kind,
              })),
          };
        case 'session.topology': {
          const own = [...panes.values()].filter((p) => p.projectId === project);
          return {
            revision: 1,
            // The daemon always sends a list, empty or not.
            sessions: own.map((p) => ({
              session_id: p.sessionId,
              windows: [
                {
                  window_id: `window-${p.paneId}`,
                  panes: [
                    {
                      session_id: p.sessionId,
                      pane_id: p.paneId,
                      key: p.key,
                      exited: p.exited,
                      cols: 80,
                      rows: 24,
                      kind: p.kind,
                      ...(p.spec ? { resume_spec: p.spec } : {}),
                    },
                  ],
                },
              ],
            })),
          };
        }
        case 'mux.upgrade':
          daemon.onUpgrade?.();
          daemon.upgrades.push(data);
          daemon.respawn = 'current';
          return {};
        case 'mux.shutdown':
          if ([...panes.values()].some((p) => !p.exited)) throw new Error('mux shutdown refused while live sessions exist');
          // Stops listening at once (Node removes the socket path with the listener); the clients are ended after the
          // answer went out.
          for (const server of servers.splice(0)) server.close();
          daemon.stopped = true;
          daemon.onShutdown?.();
          if (daemon.dropShutdownAnswer) {
            for (const socket of sockets) socket.destroy();
            return 'hang';
          }
          setImmediate(() => {
            for (const socket of sockets) socket.end();
          });
          return {};
        case 'pane.respawn':
          if (data['command']) return {};
          if (daemon.respawn === 'old') throw new Error('unknown mux operation: pane.respawn');
          if (daemon.respawn === 'accepts') return {};
          throw new Error('mux pane command is required');
        case 'session.destroy':
          panes.delete(String(data['session_id']));
          return {};
        case 'session.attach':
          return { seed: new Uint8Array(), resume_sequence: 1 };
        case 'pane.output':
          return { outputs: [] };
        default:
          return {};
      }
    },

    /** Serve one client over `input`/`output` (the framing of the real daemon). */
    serve(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, hangUp: () => void): void {
      let buffered = Buffer.alloc(0);
      let greeted = false;
      input.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        while (buffered.byteLength >= 4) {
          const size = buffered.readUInt32BE(0);
          if (buffered.byteLength < 4 + size) return;
          const frame = decode(buffered.subarray(4, 4 + size)) as { id?: number; method?: string; project_id?: string; data?: Uint8Array };
          buffered = buffered.subarray(4 + size);
          if (!greeted) {
            if ((frame as { protocol?: unknown }).protocol === 1 && frame.method === undefined) {
              greeted = true;
              continue;
            }
            // No hello first: the connection is closed, nothing answered.
            buffered = Buffer.alloc(0);
            hangUp();
            return;
          }
          if (frame.id === undefined || !frame.method) continue;
          const send = (value: Record<string, unknown>) => {
            const payload = encode(value);
            const out = Buffer.alloc(4 + payload.byteLength);
            out.writeUInt32BE(payload.byteLength, 0);
            Buffer.from(payload).copy(out, 4);
            output.write(out);
          };
          try {
            const result = daemon.handle(frame.method, frame.project_id, frame.data ? (decode(frame.data) as Record<string, unknown>) : {});
            if (result === 'hang') continue;
            send({ id: frame.id, data: encode(result) });
          } catch (error) {
            send({ id: frame.id, error: (error as Error).message });
          }
        }
      });
    },

    /** An in-memory client channel to the daemon. */
    channel(): DuplexChannel {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      daemon.serve(stdin, stdout, () => stdout.end());
      stdin.on('finish', () => stdout.end());
      return { stdin, stdout, stderr };
    },

    /** Listen on the mux socket of `home`, as the daemon of that home does. */
    listen(home: string): Promise<void> {
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => undefined);
        daemon.serve(socket, socket, () => socket.destroy());
        socket.on('end', () => socket.end());
      });
      servers.push(server);
      return new Promise((resolve) => server.listen(localMuxSocketPath(home), () => resolve()));
    },

    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    },
  };
  return daemon;
}

/**
 * The harness sessions this profile's local cockpit-mux daemon holds in its terminal windows, of EVERY project it
 * serves: what the earlier-session gate counts as held by a terminal tab (docs/design/agent-pane-controls.md "Earlier
 * sessions: archive, delete and Pi's list"). A harness window ("Open in terminal", a Resume) stores the harness and
 * session id it was started with as the pane's `resume_spec`; the daemon returns it in `session.topology`, which is
 * per project, so every project the daemon lists is asked.
 *
 * - No daemon runs (no socket, or one nothing listens on): no window is listed, nothing is held.
 * - A daemon that answers but cannot be read (an error, a timeout, a reply of another shape, a listing without
 *   project ids, a spec this build cannot read): rejects, so the gate refuses every action.
 * - A daemon that cannot be shown to keep specs rejects too: an older daemon accepts a harness window and drops its
 *   spec, so its empty answer would say nothing. The proof is `pane.respawn`, which came after the spec in the
 *   daemon's history: asked with an empty command, a daemon that has it refuses with "command is required" before
 *   it looks up a pane (nothing is started), an older one names an unknown operation.
 * - Windows opened under such an older daemon keep no spec after a live upgrade to a current one. The launcher
 *   leaves a marker in the mux home when it hands off from a daemon it could not prove (`PreSpecMarker`); while a
 *   spec-less terminal pane that was there at the handoff remains, this rejects (`MuxPreSpecWindowsError`).
 * - Counted: every terminal pane with a spec, live or recovered (a recovered window offers Resume of it). Not
 *   counted: a pane without a spec (a plain terminal, a new Codex window, which records no id), an agent pane (the
 *   tab memory counts those), and whatever session the harness switched to inside its TUI (the spec names the one
 *   the window was started with).
 * Nothing is started or created on the daemon (reading a topology advances its topology revision); the only write is
 * the marker in the mux home.
 */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { heldSessionOfSpec } from '@shared/agent/terminalCommand';
import { MuxClient } from '../remote/muxClient';
import type { DuplexChannel } from '../remote/transportTypes';

/** How long one daemon request may take before the listing counts as unreadable. */
export const MUX_HOLD_REQUEST_TIMEOUT_MS = 5_000;

/** The daemon running is older than the resume spec: it cannot tell which session a window runs. */
export class MuxSpecUnsupportedError extends Error {
  constructor() {
    super(
      'the terminal multiplexer (cockpit-mux) running is older than this app and cannot tell which session a ' +
        'terminal tab runs. Update it: in a development checkout run `npm run mux:build` (otherwise update the app), ' +
        'then restart the app, which updates it in place and keeps every terminal. The terminal tabs open now keep ' +
        'no session record even then: close them before you archive or delete. Do not restart the multiplexer for ' +
        'this: that ends every terminal tab',
    );
    this.name = 'MuxSpecUnsupportedError';
  }
}

function within<T>(request: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`mux ${what} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    request.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * `value[key]` as an array. The daemon always writes the key, and always as a list (an empty one is `[]`, never nil):
 * a missing key, `null` or any other value is a reply this build cannot read.
 */
function arrayAt(value: unknown, key: string, what: string): unknown[] {
  const found = value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(found)) throw new Error(`the mux daemon's ${what} has no ${key} list`);
  return found;
}

/** Resolves when the daemon keeps resume specs; rejects otherwise, or when that cannot be told. */
export async function proveSpecSupport(client: MuxClient, timeoutMs: number): Promise<void> {
  try {
    await within(client.request('pane.respawn', { pane_id: '', command: '' }, ''), timeoutMs, 'pane.respawn probe');
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/command is required/i.test(text)) return;
    if (/unknown mux operation/i.test(text)) throw new MuxSpecUnsupportedError();
    throw error;
  }
  throw new Error('the mux daemon answered an empty respawn; its specs cannot be trusted');
}

/** Terminal panes that were there when the launcher handed off from a daemon it could not prove keeps specs. */
export class MuxPreSpecWindowsError extends Error {
  constructor(readonly count: number) {
    super(
      `${count} terminal ${count === 1 ? 'tab was' : 'tabs were'} open when the terminal multiplexer was updated ` +
        'from a version that kept no session record, so the cockpit cannot tell which session they run; close ' +
        `${count === 1 ? 'it' : 'them'} to archive or delete earlier sessions`,
    );
    this.name = 'MuxPreSpecWindowsError';
  }
}

/**
 * A pane of the daemon, by project and pane id. A pane id CAN come back: the daemon's counter is in memory only and
 * is reseeded from the highest surviving id on a handoff or restart, and a closed pane's row is deleted. A new pane
 * given a recorded id then counts as a window from before (a false refusal until it closes), never a miss; the record
 * is pruned to the panes still there on every read, which keeps that window short.
 */
type PaneRef = [projectId: string, paneId: string];

/**
 * The mux home's record of a handoff from a daemon that could not be proven to keep specs. `panes: null`: written
 * before the handoff, the panes not read yet (every spec-less terminal pane then counts); otherwise the spec-less
 * terminal panes found after it. Gone once none of them remains.
 */
export interface PreSpecMarker {
  /** Null when there is none. Rejects when it exists but cannot be read. */
  read(): Promise<{ panes: PaneRef[] | null } | null>;
  write(panes: PaneRef[] | null): Promise<void>;
  clear(): Promise<void>;
}

const MARKER_FILE = 'spec-unproven-panes.json';
let markerWrites = 0;

function isPaneRef(value: unknown): value is PaneRef {
  return Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === 'string' && v !== '');
}

/** The marker as a file in the mux home: written to a temporary file and renamed in place, owner-only. */
export function preSpecMarker(home: string): PreSpecMarker {
  const path = join(home, MARKER_FILE);
  return {
    async read() {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const panes = (parsed as { v?: unknown; panes?: unknown } | undefined)?.panes;
      if ((parsed as { v?: unknown } | undefined)?.v !== 1 || !(panes === null || (Array.isArray(panes) && panes.every(isPaneRef)))) {
        throw new Error(`the mux home's ${MARKER_FILE} cannot be read`);
      }
      return { panes: panes as PaneRef[] | null };
    },
    async write(panes) {
      const temporary = `${path}.incoming-${process.pid}-${(markerWrites += 1)}-${randomUUID()}`;
      await writeFile(temporary, JSON.stringify({ v: 1, panes }), { mode: 0o600 });
      await rename(temporary, path);
    },
    async clear() {
      await rm(path, { force: true });
    },
  };
}

/** One harness window: the session it was started on and the pane that runs it. `paneId` '' when the daemon named none. */
export interface MuxHarnessPane {
  harness: string;
  sessionId: string;
  projectId: string;
  paneId: string;
}

/**
 * Every `{harness, sessionId}` a harness window of the daemon holds. `connect` reaches the daemon that runs now, or
 * answers null when positively none runs (`connectRunningLocalMux`; on another host `connectRunningRemoteMux`); it
 * never starts one. `marker`: the mux home's record of an unproven handoff (see the file comment).
 */
export async function muxHarnessSessions(
  connect: () => Promise<DuplexChannel | null>,
  timeoutMs: number = MUX_HOLD_REQUEST_TIMEOUT_MS,
  marker?: PreSpecMarker,
): Promise<Array<{ harness: string; sessionId: string }>> {
  const panes = await muxHarnessPanes(connect, timeoutMs, marker);
  return panes.map(({ harness, sessionId }) => ({ harness, sessionId }));
}

/** {@link muxHarnessSessions} with each window's pane identity. */
export async function muxHarnessPanes(
  connect: () => Promise<DuplexChannel | null>,
  timeoutMs: number = MUX_HOLD_REQUEST_TIMEOUT_MS,
  marker?: PreSpecMarker,
): Promise<MuxHarnessPane[]> {
  const channel = await connect();
  if (!channel) return [];
  const client = new MuxClient(channel);
  try {
    client.open();
    await proveSpecSupport(client, timeoutMs);
    // A project-less list is the daemon's discovery operation: every project's sessions, each with its project.
    const listed = await within(client.request<unknown>('session.list', {}, ''), timeoutMs, 'session.list');
    const projects = new Set<string>();
    for (const item of arrayAt(listed, 'sessions', 'session list')) {
      const projectId = item && typeof item === 'object' ? (item as { project_id?: unknown }).project_id : undefined;
      if (typeof projectId !== 'string' || projectId === '') {
        throw new Error('the mux daemon listed a session without its project');
      }
      projects.add(projectId);
    }
    const held: MuxHarnessPane[] = [];
    const specless: PaneRef[] = [];
    for (const projectId of projects) {
      const topology = await within(client.request<unknown>('session.topology', {}, projectId), timeoutMs, 'session.topology');
      for (const session of arrayAt(topology, 'sessions', 'topology')) {
        for (const window of arrayAt(session, 'windows', 'topology session')) {
          for (const pane of arrayAt(window, 'panes', 'topology window')) {
            const { kind, pane_id: paneId, resume_spec: spec } = (pane ?? {}) as {
              kind?: unknown;
              pane_id?: unknown;
              resume_spec?: unknown;
            };
            if (kind === 'agent') continue;
            if (spec === undefined) {
              if (typeof paneId !== 'string' || paneId === '') throw new Error('the mux daemon listed a pane without its id');
              specless.push([projectId, paneId]);
              continue;
            }
            // A spec is stored only for a window started on a known session: one this build cannot read says nothing.
            const named = heldSessionOfSpec(spec);
            if (!named) throw new Error('the mux daemon returned a terminal session record this build cannot read');
            held.push({ ...named, projectId, paneId: typeof paneId === 'string' ? paneId : '' });
          }
        }
      }
    }
    const mark = marker ? await marker.read() : null;
    if (marker && mark) {
      const recorded = mark.panes;
      const suspects = recorded === null ? specless : specless.filter(([p, id]) => recorded.some(([rp, rid]) => rp === p && rid === id));
      // Pending: record what is there now. Recorded: keep only the panes still there, so an id a closed pane leaves
      // behind and the daemon hands out again stops counting once it was seen gone.
      if (recorded === null || suspects.length < recorded.length) await marker.write(suspects);
      if (suspects.length > 0) throw new MuxPreSpecWindowsError(suspects.length);
      await marker.clear().catch(() => undefined);
    }
    return held;
  } finally {
    client.close();
    // A daemon that stopped answering must not keep the socket open.
    channel.stdin.destroy?.();
  }
}

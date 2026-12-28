// @vitest-environment node
/**
 * `registerWindowMoveIpc`: moves, deletes and merges run one at a time (a delete enumerates a project's windows
 * and moves each; a concurrent move or second delete would race it), and every reply is typed.
 */
import { describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (event: unknown, req?: unknown) => unknown>();
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (event: unknown, req?: unknown) => unknown) => handlers.set(channel, fn) } }));

import { Channels } from '@shared/ipc/channels';
import type { MuxTopologySnapshot } from '../providers/types';
import { registerWindowMoveIpc } from './moveIpc';
import type { MoveScope, MoveWindowDeps } from './moveWindow';
import type { ProjectLifecycleDeps } from './projectLifecycle';

const empty = { epoch: 'e', revision: 1, sessions: [] } as unknown as MuxTopologySnapshot;
const topology = (key: string): MuxTopologySnapshot =>
  ({
    epoch: 'e',
    revision: 1,
    sessions: [
      {
        sessionId: 'session-2',
        windowOrder: [`w-${key}`],
        activeWindowId: `w-${key}`,
        windows: [
          {
            windowId: `w-${key}`,
            activePaneId: null,
            zoomedPaneId: null,
            layout: null,
            panes: [{ sessionId: 's', paneId: 'p', key, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind: 'terminal', hostRef: null }],
          },
        ],
      },
    ],
  }) as unknown as MuxTopologySnapshot;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function rig(over: { listedThrows?: boolean } = {}) {
  const log: string[] = [];
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const scope: MoveScope = {
    projectId: 'p-a',
    hostId: 'local',
    connected: true,
    directory: '/w',
    spec: null,
    listMuxTopology: async () => empty,
    isHarnessTerminal: async () => false,
    moveMuxWindow: async (windowId) => {
      log.push(`start ${windowId}`);
      await gates.get(windowId)?.promise;
      log.push(`end ${windowId}`);
      return { source: empty, target: empty, movedKeys: [] };
    },
  };
  const move: MoveWindowDeps = {
    homeHostOf: (p) => (p === 'p-a' || p === 'p-b' ? 'local' : null),
    isNameOnly: () => false,
    promote: () => undefined,
    demote: () => true,
    agents: { record: () => null, moveRecord: () => undefined, moveTab: () => true, moveView: () => undefined, reconcile: () => undefined },
    terminals: {
      scope: (scopeId) => ({ ...scope, listMuxTopology: async () => topology(scopeId === 'p-a' ? 'k-1' : 'k-2') }),
      movedOut: () => undefined,
      movedIn: () => undefined,
    },
    windowsChanged: () => undefined,
    projectsChanged: () => undefined,
  };
  const lifecycle = {
    isListed: (p: string) => {
      if (over.listedThrows) throw new Error('store unavailable');
      return p === 'p-a' || p === 'p-b';
    },
    isNameOnly: () => false,
    windowsOf: async () => {
      log.push('delete enumerates');
      return [];
    },
    removeListed: async () => void log.push('delete removes'),
    recordHomeWindows: () => undefined,
    projectsChanged: () => undefined,
  } as unknown as ProjectLifecycleDeps;
  registerWindowMoveIpc({ move, lifecycle });
  return { log, gates };
}

const call = (channel: string, req?: unknown): Promise<unknown> => Promise.resolve(handlers.get(channel)!({}, req));
const termMove = (paneKey: string) => ({ projectId: 'p-a', window: { kind: 'terminal', scopeId: 'p-a', paneKey }, targetProjectId: 'p-b' });

describe('registerWindowMoveIpc', () => {
  it('runs a second move only after the first finished, and a delete only after both', async () => {
    const { log, gates } = rig();
    gates.set('w-k-1', deferred());
    const first = call(Channels.windowsMove, termMove('k-1'));
    const second = call(Channels.windowsMove, termMove('k-1'));
    const del = call(Channels.projectsDelete, { projectId: 'p-a', disposition: { kind: 'keep' } });
    await vi.waitFor(() => expect(log).toEqual(['start w-k-1']));
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(['start w-k-1']);
    gates.get('w-k-1')!.resolve();
    await expect(first).resolves.toMatchObject({ result: { ok: true } });
    await second;
    await expect(del).resolves.toMatchObject({ result: { ok: true } });
    expect(log).toEqual(['start w-k-1', 'end w-k-1', 'start w-k-1', 'end w-k-1', 'delete enumerates', 'delete removes']);
  });

  it('a merge waits for a move too, and a failed run does not stop the queue', async () => {
    const { log, gates } = rig();
    gates.set('w-k-1', deferred());
    const first = call(Channels.windowsMove, termMove('k-1'));
    const merge = call(Channels.projectsMerge, { from: 'p-a', into: 'p-b' });
    await vi.waitFor(() => expect(log).toEqual(['start w-k-1']));
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(['start w-k-1']);
    gates.get('w-k-1')!.resolve();
    await first;
    await expect(merge).resolves.toMatchObject({ result: { ok: true } });
    expect(log.slice(-2)).toEqual(['delete enumerates', 'delete removes']);
    // A refusal (an invalid request) is an answer, and the next request still runs.
    await expect(call(Channels.windowsMove, { projectId: 'p-a' })).resolves.toMatchObject({ result: { ok: false, reason: 'invalid' } });
    await expect(call(Channels.windowsMove, termMove('k-1'))).resolves.toMatchObject({ result: { ok: true } });
  });

  it('a run that throws rejects its own call only: the one queued behind it still runs', async () => {
    const { log, gates } = rig({ listedThrows: true });
    gates.set('w-k-1', deferred());
    const first = call(Channels.windowsMove, termMove('k-1'));
    const del = call(Channels.projectsDelete, { projectId: 'p-a', disposition: { kind: 'keep' } });
    const after = call(Channels.windowsMove, termMove('k-1'));
    await vi.waitFor(() => expect(log).toEqual(['start w-k-1']));
    gates.get('w-k-1')!.resolve();
    await first;
    await expect(del).rejects.toThrow('store unavailable');
    await expect(after).resolves.toMatchObject({ result: { ok: true } });
    expect(log).toEqual(['start w-k-1', 'end w-k-1', 'start w-k-1', 'end w-k-1']);
  });

  it('acknowledge answers a typed refusal for bad input', async () => {
    rig();
    await expect(call(Channels.windowsAcknowledgeOrphans, { ids: 7 })).resolves.toEqual({ ok: false, reason: 'invalid' });
  });
});

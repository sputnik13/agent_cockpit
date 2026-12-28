// @vitest-environment node
/**
 * The decisions of the production wiring, over fakes: `cockpit open` from a moved window is redirected only to a
 * project homed on the same host, a delete never disposes of the Run panel's terminal, and a window of a scope that
 * is not connected is never closed.
 */
import { describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '../providers/types';
import type { WindowRecord } from '../store/windows';
import { closeProjectWindow, forgetOrphanRecord, listProjectWindows, muxPaneOwner, recordKeptHomeWindows } from './moveWiringCore';

const pane = (key: string, kind: 'agent' | 'terminal' = 'terminal') => ({ sessionId: 's', paneId: `p-${key}`, key, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind, hostRef: null });
const topo = (windows: Array<{ windowId: string; keys: Array<[string, ('agent' | 'terminal')?]> }>, sessionId = 'session-2'): MuxTopologySnapshot =>
  ({
    epoch: 'e',
    revision: 1,
    sessions: [
      {
        sessionId,
        windowOrder: windows.map((w) => w.windowId),
        activeWindowId: windows[0]?.windowId ?? null,
        windows: windows.map((w) => ({ windowId: w.windowId, activePaneId: null, zoomedPaneId: null, layout: null, panes: w.keys.map(([k, kind]) => pane(k, kind)) })),
      },
    ],
  }) as unknown as MuxTopologySnapshot;

describe('muxPaneOwner (cockpit open from a moved window)', () => {
  const homes: Record<string, string> = { 'p-a': 'local', 'p-b': 'local', 'p-box': 'h-box' };
  const owners: Record<string, string> = { 'local k-1': 'p-b', 'local k-2': 'p-box', 'local k-3': 'p-a' };
  const owner = muxPaneOwner({ homeHostOf: (p) => homes[p] ?? null, ownerOfKey: (h, k) => owners[`${h} ${k}`] ?? null });

  it('redirects to the project whose record holds the key, homed on the same host', () => {
    expect(owner('p-a', 'k-1')).toBe('p-b');
  });

  it('never redirects to a project homed on another host, to itself, or for an unknown key or project', () => {
    expect(owner('p-a', 'k-2')).toBeNull();
    expect(owner('p-a', 'k-3')).toBeNull();
    expect(owner('p-a', 'k-none')).toBeNull();
    expect(owner('p-gone', 'k-1')).toBeNull();
  });
});

describe('listProjectWindows (what a delete disposes of)', () => {
  const base = {
    agentWindowIds: () => ['agent-1'],
    homeTopology: async () =>
      topo([
        { windowId: 'w-1', keys: [['k-1']] },
        { windowId: 'w-run', keys: [['run']] },
        { windowId: 'w-3', keys: [['agent:agent-9', 'agent'], ['k-3']] },
        { windowId: 'w-4', keys: [['agent:agent-8', 'agent']] },
      ]),
    offHomeRecords: () => [
      { id: 'rec-1', scopeId: 'p-a\0h-box', backendRef: 'k-off' },
      { id: 'rec-run', scopeId: 'p-a\0h-box', backendRef: 'run' },
      { id: 'rec-dup', scopeId: 'p-a', backendRef: 'k-1' },
    ],
  };

  it("lists agents, the home's terminal windows by a terminal key and off-home records, never the Run terminal", async () => {
    expect(await listProjectWindows(base, 'p-a')).toEqual([
      { kind: 'agent', windowId: 'agent-1', agentId: 'agent-1' },
      { kind: 'terminal', windowId: 'w-1', scopeId: 'p-a', paneKey: 'k-1' },
      { kind: 'terminal', windowId: 'w-3', scopeId: 'p-a', paneKey: 'k-3' },
      { kind: 'terminal', windowId: 'rec-1', scopeId: 'p-a\0h-box', paneKey: 'k-off' },
    ]);
  });

});

describe('closeProjectWindow (close disposition)', () => {
  const rig = (connected: boolean) => {
    const calls: string[] = [];
    const close = closeProjectWindow<{ id: string }>({
      closeAgent: async (ref) => void calls.push(`agent ${ref.projectId} ${ref.agentId}`),
      provider: (scopeId) => ({ id: scopeId }),
      connected: () => connected,
      topology: async () => topo([{ windowId: 'w-2', keys: [['k-2'], ['k-2b']] }], 'session-7'),
      destroyWindow: async (_p, projectId, sessionId, windowId, destroyed) => {
        calls.push(`destroy ${projectId} ${sessionId} ${windowId}`);
        destroyed(['k-2', 'k-2b']);
      },
      recordClosed: (scopeId, keys) => calls.push(`closed ${scopeId} ${keys.join(',')}`),
    });
    return { close, calls };
  };

  it('destroys a connected mux window as a tab close does and records it closed', async () => {
    const { close, calls } = rig(true);
    await close('p-a', { kind: 'terminal', windowId: 'w-2', scopeId: 'p-a', paneKey: 'k-2b' });
    await close('p-a', { kind: 'agent', windowId: 'agent-1', agentId: 'agent-1' });
    expect(calls).toEqual(['destroy p-a session-7 w-2', 'closed p-a k-2,k-2b', 'agent p-a agent-1']);
  });

  it('refuses a window whose scope is not connected (its provider is still there), and one no longer on the host', async () => {
    const off = rig(false);
    await expect(off.close('p-a', { kind: 'terminal', windowId: 'w-2', scopeId: 'p-a', paneKey: 'k-2' })).rejects.toThrow(/not connected/);
    expect(off.calls).toEqual([]);
    const on = rig(true);
    await expect(on.close('p-a', { kind: 'terminal', windowId: 'w-9', scopeId: 'p-a', paneKey: 'k-none' })).rejects.toThrow(/no longer/);
  });
});

describe('forgetOrphanRecord', () => {
  const rec = (kind: 'agent' | 'terminal'): WindowRecord =>
    ({ id: 'w-1', projectId: 'p-gone', kind, hostId: 'local', conn: null, directory: '/w', locationRoot: null, backendRef: null, harness: null, title: null, sortHint: null, createdAt: 'x', closedAt: null }) as WindowRecord;

  it("an agent window's tab memory goes first, then the record; a terminal window's record only", () => {
    const calls: string[] = [];
    const forget = forgetOrphanRecord({
      forgetTab: (p, a, h) => (calls.push(`tab ${p} ${a} ${h}`), true),
      deleteRecord: (id) => (calls.push(`record ${id}`), true),
      warn: () => undefined,
    });
    expect(forget(rec('agent'))).toBe('forgotten');
    expect(forget(rec('terminal'))).toBe('forgotten');
    expect(calls).toEqual(['tab p-gone w-1 local', 'record w-1', 'record w-1']);
  });

  it('keeps the record when the tab memory cannot be changed', () => {
    const deleteRecord = vi.fn(() => true);
    const forget = forgetOrphanRecord({
      forgetTab: () => {
        throw new Error('newer build');
      },
      deleteRecord,
      warn: () => undefined,
    });
    expect(forget(rec('agent'))).toBe('memory-failed');
    expect(deleteRecord).not.toHaveBeenCalled();
  });

  it('a record already gone is not-found', () => {
    const forget = forgetOrphanRecord({ forgetTab: () => true, deleteRecord: () => false, warn: () => undefined });
    expect(forget(rec('terminal'))).toBe('not-found');
  });
});

describe('recordKeptHomeWindows (keep disposition)', () => {
  const windows = [
    { kind: 'agent' as const, windowId: 'agent-1', agentId: 'agent-1' },
    { kind: 'terminal' as const, windowId: 'w1', scopeId: 'p', paneKey: 'k1' },
    { kind: 'terminal' as const, windowId: 'rec-2', scopeId: 'p\0h-other', paneKey: 'k2' },
    { kind: 'terminal' as const, windowId: 'w3', scopeId: 'p', paneKey: 'k3' },
  ];
  const remote = { kind: 'remote' as const, user: 'me', host: 'box', port: 22, remotePath: '/srv/p' };

  it("records the home scope's terminal windows in one call, at the spec's directory", () => {
    const keptAtHome = vi.fn(() => 2);
    recordKeptHomeWindows({ homeOf: () => ({ hostId: 'me@box:22', root: '/srv/p' }), specOf: () => remote, recorder: { keptAtHome } })('p', windows);
    expect(keptAtHome).toHaveBeenCalledWith('p', 'me@box:22', remote, '/srv/p', ['k1', 'k3']);
  });

  it('throws when the project has no home location, recording nothing', () => {
    const keptAtHome = vi.fn(() => 0);
    const record = recordKeptHomeWindows({ homeOf: () => null, specOf: () => remote, recorder: { keptAtHome } });
    expect(() => record('p', windows)).toThrow('the project has no home location');
    expect(keptAtHome).not.toHaveBeenCalled();
  });

  it("passes the recorder's failure on (the delete refuses)", () => {
    const keptAtHome = vi.fn((): number => {
      throw new Error('database is locked');
    });
    const record = recordKeptHomeWindows({ homeOf: () => ({ hostId: 'local', root: '/w' }), specOf: () => null, recorder: { keptAtHome } });
    expect(() => record('p', windows)).toThrow('database is locked');
    expect(keptAtHome).toHaveBeenCalledWith('p', 'local', null, '/w', ['k1', 'k3']);
  });
});

// @vitest-environment node
/**
 * `windows:move` over fakes of its seams: every refusal changes nothing, an agent move writes only the
 * app's memory (record, tab memory, view) and never the host, and a mux terminal move goes through the daemon's
 * `window.move` with its refusals typed (an older daemon: reconnect to update).
 */
import { describe, expect, it } from 'vitest';
import type { MuxTopologySnapshot } from '../providers/types';
import type { WindowRecord } from '../store/windows';
import { MuxMoveUnsupportedError } from '../providers/remote/muxTerminal';
import { moveWindow, type MoveScope, type MoveWindowDeps } from './moveWindow';

const record = (over: Partial<WindowRecord> = {}): WindowRecord => ({
  id: 'agent-1',
  projectId: 'p-a',
  kind: 'agent',
  hostId: 'local',
  conn: null,
  directory: '/w/a',
  locationRoot: null,
  backendRef: null,
  harness: 'claude',
  title: null,
  sortHint: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  closedAt: null,
  ...over,
});

const topology = (panes: Array<{ key: string; kind?: 'agent' | 'terminal' }>, windowId = 'w-2'): MuxTopologySnapshot => ({
  epoch: 'e',
  revision: 1,
  sessions: [
    {
      sessionId: 'session-2',
      windowOrder: ['w-1', windowId],
      activeWindowId: windowId,
      windows: [
        { windowId: 'w-1', activePaneId: null, zoomedPaneId: null, layout: null, panes: [{ sessionId: 'session-2', paneId: 'pa', key: 'root-key', exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind: 'terminal', hostRef: null }] },
        {
          windowId,
          activePaneId: null,
          zoomedPaneId: null,
          layout: null,
          panes: panes.map((p, i) => ({ sessionId: `session-${10 + i}`, paneId: `p${i}`, key: p.key, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind: p.kind ?? 'terminal', hostRef: null })),
        },
      ],
    },
  ],
} as unknown as MuxTopologySnapshot);

interface Log {
  calls: string[];
}

function deps(over: {
  homes?: Record<string, string>;
  nameOnly?: string[];
  records?: Record<string, WindowRecord>;
  moveTab?: () => boolean;
  scope?: Partial<MoveScope> | null;
  daemon?: () => Promise<{ movedKeys: string[] }>;
  topo?: MuxTopologySnapshot;
  promoteFails?: boolean;
  demoteOk?: boolean;
} = {}): { deps: MoveWindowDeps; log: Log } {
  const log: Log = { calls: [] };
  const homes = over.homes ?? { 'p-a': 'local', 'p-b': 'local', 'p-box': 'h-box' };
  const records = over.records ?? { 'agent-1': record() };
  const scope: MoveScope | null =
    over.scope === null
      ? null
      : {
          projectId: 'p-a',
          hostId: 'local',
          connected: true,
          directory: '/w/a',
          spec: { kind: 'local', rootPath: '/w/a' },
          listMuxTopology: async () => over.topo ?? topology([{ key: 'k-1' }, { key: 'k-2' }]),
          destroyPane: async (sessionId) => {
            log.calls.push(`destroy ${sessionId}`);
          },
          moveMuxWindow: async (windowId, target) => {
            log.calls.push(`daemon.move ${windowId} ${target}`);
            const r = over.daemon ? await over.daemon() : { movedKeys: ['k-1', 'k-2'] };
            return { source: topology([]), target: topology([]), movedKeys: r.movedKeys };
          },
          ...over.scope,
        };
  const d: MoveWindowDeps = {
    homeHostOf: (p) => homes[p] ?? null,
    isNameOnly: (p) => (over.nameOnly ?? []).includes(p),
    promote: (p, h, dir) => {
      log.calls.push(`promote ${p} ${h} ${dir}`);
      if (over.promoteFails) throw new Error('no address');
      homes[p] = h;
    },
    demote: (p) => {
      log.calls.push(`demote ${p}`);
      delete homes[p];
      return over.demoteOk ?? true;
    },
    agents: {
      record: (id) => records[id] ?? null,
      moveRecord: (id, to) => {
        log.calls.push(`record ${id} ${to}`);
        records[id] = { ...records[id]!, projectId: to };
      },
      moveTab: (from, to, id, host) => {
        log.calls.push(`tab ${id} ${from}->${to} @${host}`);
        return over.moveTab ? over.moveTab() : true;
      },
      moveView: (ref, to) => log.calls.push(`view ${ref.agentId} ${ref.projectId}->${to}`),
      reconcile: (p) => log.calls.push(`reconcile ${p}`),
    },
    terminals: {
      scope: () => scope,
      movedOut: (s, keys) => log.calls.push(`out ${s} ${keys.join(',')}`),
      movedIn: (p, h, _spec, dir, key) => log.calls.push(`in ${p} ${h} ${dir} ${key}`),
    },
    windowsChanged: (p) => log.calls.push(`changed ${p}`),
    projectsChanged: () => log.calls.push('projects'),
  };
  return { deps: d, log };
}

const agentMove = (target = 'p-b', agentId = 'agent-1') => ({ projectId: 'p-a', window: { kind: 'agent', agentId }, targetProjectId: target });
const termMove = (target = 'p-b', paneKey = 'k-2') => ({ projectId: 'p-a', window: { kind: 'terminal', scopeId: 'p-a', paneKey }, targetProjectId: target });

describe('windows:move', () => {
  it('an agent window: record, tab memory and view move, both projects re-read; nothing reaches a host', async () => {
    const { deps: d, log } = deps();
    const result = await moveWindow(d, agentMove());
    expect(result).toMatchObject({ ok: true, kind: 'agent', windowId: 'agent-1', projectId: 'p-a', targetProjectId: 'p-b', hostId: 'local', promoted: false });
    expect(log.calls).toEqual([
      'record agent-1 p-b',
      'tab agent-1 p-a->p-b @local',
      'view agent-1 p-a->p-b',
      'reconcile p-a',
      'reconcile p-b',
      'changed p-a',
      'changed p-b',
    ]);
    expect(log.calls.some((c) => c.startsWith('daemon'))).toBe(false);
  });

  it('refuses, changing nothing: same project, unknown target, unknown window', async () => {
    for (const [req, reason] of [
      [agentMove('p-a'), 'same-project'],
      [agentMove('p-none'), 'unknown-project'],
      [agentMove('p-b', 'agent-x'), 'unknown-window'],
      [{ projectId: 'p-a', window: { kind: 'shell' }, targetProjectId: 'p-b' }, 'invalid'],
      [{ projectId: 'p-a', window: { kind: 'agent', agentId: 'a\0b' }, targetProjectId: 'p-b' }, 'invalid'],
    ] as const) {
      const { deps: d, log } = deps();
      const result = await moveWindow(d, req);
      expect(result).toMatchObject({ ok: false, reason });
      expect(log.calls).toEqual([]);
    }
  });

  it('an agent window moves into a project whose folder is on another host: it stays on its own host (record, tab memory and view only)', async () => {
    const { deps: d, log } = deps();
    const result = await moveWindow(d, agentMove('p-box'));
    // The window's host is unchanged (`local`); only the project it belongs to changes.
    expect(result).toMatchObject({ ok: true, kind: 'agent', windowId: 'agent-1', targetProjectId: 'p-box', hostId: 'local', promoted: false });
    expect(log.calls).toEqual(['record agent-1 p-box', 'tab agent-1 p-a->p-box @local', 'view agent-1 p-a->p-box', 'reconcile p-a', 'reconcile p-box', 'changed p-a', 'changed p-box']);
    expect(log.calls.some((c) => c.startsWith('daemon') || c.startsWith('destroy'))).toBe(false);
    // A target the tab memory cannot place on the window's host is refused with the record put back.
    const refused = deps({
      moveTab: () => {
        throw new Error("the target project cannot be placed on the window's host");
      },
    });
    expect(await moveWindow(refused.deps, agentMove('p-box'))).toMatchObject({ ok: false, reason: 'failed' });
    expect(refused.log.calls).toEqual(['record agent-1 p-box', 'tab agent-1 p-a->p-box @local', 'record agent-1 p-a']);
  });

  it('an agent window of another project, or one marked closed, is not this project\'s', async () => {
    const { deps: d, log } = deps({ records: { 'agent-1': record({ projectId: 'p-c' }) } });
    expect(await moveWindow(d, agentMove())).toMatchObject({ ok: false, reason: 'unknown-window' });
    const closed = deps({ records: { 'agent-1': record({ closedAt: '2026-01-02T00:00:00.000Z' }) } });
    expect(await moveWindow(closed.deps, agentMove())).toMatchObject({ ok: false, reason: 'unknown-window' });
    expect([...log.calls, ...closed.log.calls]).toEqual([]);
  });

  it('a refused tab-memory move puts the record back and moves no view', async () => {
    const { deps: d, log } = deps({
      moveTab: () => {
        throw new Error('the agent tab memory cannot be saved now');
      },
    });
    expect(await moveWindow(d, agentMove())).toMatchObject({ ok: false, reason: 'failed' });
    expect(log.calls).toEqual(['record agent-1 p-b', 'tab agent-1 p-a->p-b @local', 'record agent-1 p-a']);
  });

  it('a name-only target is located at the window\'s host and directory, then announced', async () => {
    const { deps: d, log } = deps({ homes: { 'p-a': 'local' }, nameOnly: ['p-new'] });
    const result = await moveWindow(d, agentMove('p-new'));
    expect(result).toMatchObject({ ok: true, promoted: true });
    expect(log.calls.slice(0, 4)).toEqual(['promote p-new local /w/a', 'record agent-1 p-new', 'tab agent-1 p-a->p-new @local', 'projects']);
  });

  it('a mux terminal window: the daemon moves it by the window holding the pane key; records follow', async () => {
    const { deps: d, log } = deps();
    const result = await moveWindow(d, { ...termMove(), window: { ...termMove().window, windowIdHint: 'w-stale' } });
    expect(result).toMatchObject({ ok: true, kind: 'terminal', windowId: 'w-2', hostId: 'local', scopes: ['p-a', 'p-b'] });
    expect(log.calls).toEqual(['daemon.move w-2 p-b', 'out p-a k-1,k-2', 'in p-b local /w/a k-1', 'changed p-a', 'changed p-b']);
  });

  it('the pane key decides, never the window id hint (a hint naming another window moves the key\'s window)', async () => {
    const { deps: d, log } = deps();
    const req = { ...termMove(), window: { ...termMove().window, windowIdHint: 'w-1' } };
    expect(await moveWindow(d, req)).toMatchObject({ ok: true, windowId: 'w-2' });
    expect(log.calls[0]).toBe('daemon.move w-2 p-b');
  });

  it('an agent split inside a moved terminal window moves with it (app memory only)', async () => {
    const { deps: d, log } = deps({ topo: topology([{ key: 'k-1' }, { key: 'agent:agent-1', kind: 'agent' }]) });
    expect(await moveWindow(d, termMove('p-b', 'k-1'))).toMatchObject({ ok: true });
    expect(log.calls).toContain('record agent-1 p-b');
    expect(log.calls).toContain('view agent-1 p-a->p-b');
  });

  it('a mux terminal window moves into a project homed on another host: it becomes that project\'s window here', async () => {
    const { deps: d, log } = deps();
    const result = await moveWindow(d, termMove('p-box'));
    expect(result).toMatchObject({ ok: true, kind: 'terminal', hostId: 'local', targetProjectId: 'p-box', scopes: ['p-a', 'p-box\0local'] });
    expect(log.calls).toEqual(['daemon.move w-2 p-box', 'out p-a k-1,k-2', 'in p-box local /w/a k-1', 'changed p-a', 'changed p-box']);
    // The same from a window on another host (h-box) into p-b, homed on local, is an off-home window of p-b there.
    const off = deps({ scope: { hostId: 'h-box' } });
    expect(await moveWindow(off.deps, termMove('p-b'))).toMatchObject({ ok: true, hostId: 'h-box', scopes: ['p-a', 'p-b\0h-box'] });
  });

  it('a terminal window showing an agent moves into a project homed on another host: the agent is taken out of the window first and arrives as a tab', async () => {
    const { deps: d, log } = deps({ topo: topology([{ key: 'k-1' }, { key: 'agent:agent-1', kind: 'agent' }]) });
    expect(await moveWindow(d, termMove('p-box', 'k-1'))).toMatchObject({ ok: true, kind: 'terminal', targetProjectId: 'p-box' });
    // The agent's pane (a view only the project folder's host places) is destroyed BEFORE the host moves the window.
    expect(log.calls.indexOf('destroy session-11')).toBeGreaterThanOrEqual(0);
    expect(log.calls.indexOf('destroy session-11')).toBeLessThan(log.calls.indexOf('daemon.move w-2 p-box'));
    expect(log.calls.filter((c) => c.startsWith('destroy'))).toEqual(['destroy session-11']);
    // The session itself moves by its own route and stays on its host.
    expect(log.calls).toContain('record agent-1 p-box');
    expect(log.calls).toContain('tab agent-1 p-a->p-box @local');
    // Into a project on the window's own host nothing is taken out: the split moves with the window.
    const same = deps({ topo: topology([{ key: 'k-1' }, { key: 'agent:agent-1', kind: 'agent' }]) });
    expect(await moveWindow(same.deps, termMove('p-b', 'k-1'))).toMatchObject({ ok: true });
    expect(same.log.calls.some((c) => c.startsWith('destroy'))).toBe(false);
  });

  it('a view that cannot be taken out refuses the move with nothing moved; a host refusal after it places the view again', async () => {
    const topo = topology([{ key: 'k-1' }, { key: 'agent:agent-1', kind: 'agent' }]);
    const stuck = deps({ topo, scope: { destroyPane: async () => Promise.reject(new Error('daemon gone')) } });
    const r = await moveWindow(stuck.deps, termMove('p-box', 'k-1'));
    expect(r).toMatchObject({ ok: false, reason: 'failed', message: expect.stringContaining('could not be taken out') });
    expect(stuck.log.calls).toEqual(['reconcile p-a']);
    // The host refuses the move after the view was taken out: the source's reconcile places it again.
    const refusedByHost = deps({ topo, daemon: async () => Promise.reject(new Error('mux window is not found')) });
    expect(await moveWindow(refusedByHost.deps, termMove('p-box', 'k-1'))).toMatchObject({ ok: false });
    expect(refusedByHost.log.calls).toEqual(['destroy session-11', 'daemon.move w-2 p-box', 'reconcile p-a']);
  });

  it('a harness terminal window moves into a project homed on another host like any terminal window', async () => {
    const { deps: d, log } = deps();
    expect(await moveWindow(d, termMove('p-box'))).toMatchObject({ ok: true, kind: 'terminal', hostId: 'local', scopes: ['p-a', 'p-box\0local'] });
    expect(log.calls[0]).toBe('daemon.move w-2 p-box');
  });

  it('refuses a terminal move: a host not connected, a pane no window holds', async () => {
    const cases: Array<[ReturnType<typeof deps>, unknown, string]> = [
      [deps({ scope: null }), termMove(), 'host-not-connected'],
      [deps({ scope: { connected: false } }), termMove(), 'host-not-connected'],
      [deps(), termMove('p-b', 'k-none'), 'unknown-window'],
      [deps(), termMove('p-b', 'agent:agent-1'), 'unknown-window'],
      [deps({ scope: { projectId: 'p-c' } }), termMove(), 'invalid'],
    ];
    for (const [{ deps: d, log }, req, reason] of cases) {
      expect(await moveWindow(d, req)).toMatchObject({ ok: false, reason });
      expect(log.calls).toEqual([]);
    }
  });

  it("types the daemon's refusals: an older daemon (reconnect to update), the first tab, the legacy window", async () => {
    for (const [err, reason] of [
      [new MuxMoveUnsupportedError(), 'mux-update-required'],
      [new Error('mux window holds the root pane of a logical session that keeps other windows'), 'first-tab'],
      [new Error('mux window belongs to the legacy primary session and cannot move'), 'legacy-primary'],
      [new Error('boom'), 'failed'],
    ] as const) {
      const { deps: d, log } = deps({
        daemon: () => {
          throw err;
        },
      });
      const result = await moveWindow(d, termMove());
      expect(result).toMatchObject({ ok: false, reason });
      if (reason === 'mux-update-required' && !result.ok) expect(result.message).toMatch(/reconnect/);
      // Nothing recorded after a refusal.
      expect(log.calls).toEqual(['daemon.move w-2 p-b']);
    }
  });

  it('a tab memory with no entry for the agent (false) refuses too: the record goes back, no view moves', async () => {
    const { deps: d, log } = deps({ moveTab: () => false });
    const result = await moveWindow(d, agentMove());
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(log.calls).toEqual(['record agent-1 p-b', 'tab agent-1 p-a->p-b @local', 'record agent-1 p-a']);
  });

  it('a name-only target of an agent move whose tab memory refuses is made name-only again', async () => {
    const { deps: d, log } = deps({ homes: { 'p-a': 'local' }, nameOnly: ['p-new'], moveTab: () => false });
    expect(await moveWindow(d, agentMove('p-new'))).toMatchObject({ ok: false, reason: 'failed' });
    expect(log.calls).toEqual(['promote p-new local /w/a', 'record agent-1 p-new', 'tab agent-1 p-a->p-new @local', 'record agent-1 p-a', 'demote p-new']);
  });

  it('a terminal move into a name-only target locates it BEFORE the host moves, and announces it after', async () => {
    const { deps: d, log } = deps({ homes: { 'p-a': 'local' }, nameOnly: ['p-new'] });
    expect(await moveWindow(d, termMove('p-new'))).toMatchObject({ ok: true, kind: 'terminal', promoted: true });
    expect(log.calls.slice(0, 3)).toEqual(['promote p-new local /w/a', 'daemon.move w-2 p-new', 'projects']);
    expect(log.calls).toContain('in p-new local /w/a k-1');
  });

  it('a name-only target the host then refuses the move into is made name-only again; one that cannot be located is refused first', async () => {
    const refused = deps({
      homes: { 'p-a': 'local' },
      nameOnly: ['p-new'],
      daemon: () => {
        throw new Error('mux window holds the root pane of a logical session that keeps other windows');
      },
    });
    expect(await moveWindow(refused.deps, termMove('p-new'))).toMatchObject({ ok: false, reason: 'first-tab' });
    expect(refused.log.calls).toEqual(['promote p-new local /w/a', 'daemon.move w-2 p-new', 'demote p-new']);
    const unlocated = deps({ homes: { 'p-a': 'local' }, nameOnly: ['p-new'], promoteFails: true });
    expect(await moveWindow(unlocated.deps, termMove('p-new'))).toMatchObject({ ok: false, reason: 'failed' });
    expect(unlocated.log.calls).toEqual(['promote p-new local /w/a']);
  });

  it('a target that stays located after a failed demote is announced, on both paths', async () => {
    const terminal = deps({
      homes: { 'p-a': 'local' },
      nameOnly: ['p-new'],
      demoteOk: false,
      daemon: () => {
        throw new Error('mux window holds the root pane of a logical session that keeps other windows');
      },
    });
    expect(await moveWindow(terminal.deps, termMove('p-new'))).toMatchObject({ ok: false, reason: 'first-tab' });
    expect(terminal.log.calls).toEqual(['promote p-new local /w/a', 'daemon.move w-2 p-new', 'demote p-new', 'projects']);
    const agent = deps({ homes: { 'p-a': 'local' }, nameOnly: ['p-new'], moveTab: () => false, demoteOk: false });
    expect(await moveWindow(agent.deps, agentMove('p-new'))).toMatchObject({ ok: false, reason: 'failed' });
    expect(agent.log.calls.slice(-2)).toEqual(['demote p-new', 'projects']);
  });

  it("the Run panel's terminal never moves: by its key, by a window holding it, and by the daemon's refusal", async () => {
    const byKey = deps();
    expect(await moveWindow(byKey.deps, termMove('p-b', 'run'))).toMatchObject({ ok: false, reason: 'run-window' });
    expect(byKey.log.calls).toEqual([]);
    const inWindow = deps({ topo: topology([{ key: 'k-1' }, { key: 'run' }]) });
    expect(await moveWindow(inWindow.deps, termMove('p-b', 'k-1'))).toMatchObject({ ok: false, reason: 'run-window' });
    expect(inWindow.log.calls).toEqual([]);
    const daemon = deps({
      daemon: () => {
        throw new Error('mux window holds a private pane and cannot move');
      },
    });
    expect(await moveWindow(daemon.deps, termMove())).toMatchObject({ ok: false, reason: 'run-window' });
  });

  it("types the daemon's exited refusals, and says which tabs the legacy refusal is about", async () => {
    for (const [err, reason] of [
      [new Error('mux window belongs to a session whose panes have all exited'), 'exited'],
      [new Error('mux move target project has only exited sessions'), 'target-exited'],
    ] as const) {
      const { deps: d } = deps({
        daemon: () => {
          throw err;
        },
      });
      expect(await moveWindow(d, termMove())).toMatchObject({ ok: false, reason });
    }
    const legacy = deps({
      daemon: () => {
        throw new Error('mux window belongs to the legacy primary session and cannot move');
      },
    });
    const result = await moveWindow(legacy.deps, termMove());
    expect(result.ok === false && result.message).toMatch(/first terminal session/);
  });

  it('every key of the moved window leaves the source records: its panes and the keys the manager let go', async () => {
    const { deps: d, log } = deps({ daemon: async () => ({ movedKeys: ['k-1', 'k-detached'] }) });
    expect(await moveWindow(d, termMove())).toMatchObject({ ok: true });
    expect(log.calls).toContain('out p-a k-1,k-2,k-detached');
  });
});

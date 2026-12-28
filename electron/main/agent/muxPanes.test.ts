import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentPanesReport } from '@shared/agent/panes';
import type { AgentHostInfo } from '@shared/agent/types';
import type { AgentPanePlacement, MuxAgentPaneApi, MuxTopologyPane, MuxTopologySnapshot } from '@shared/providers/types';
import { AgentPanesUnsupportedError } from '../providers/remote/muxTerminal';
import {
  CLOSED_PANE_RETRY_MS,
  destroyMuxSessionChecked,
  destroyMuxWindowChecked,
  hostRefOf,
  MuxAgentPanes,
  parseHostRef,
} from './muxPanes';
import { fileResumeFacts, memoryResumeFacts, type ResumeFactsStore } from './resumeFacts';

const PROFILE = '0123456789abcdef';
const OTHER = 'fedcba9876543210';

/** A stand-in daemon: one logical session, windows in order, panes with kind and host reference. */
function fakeDaemon(opts: { unsupported?: boolean } = {}) {
  let counter = 0;
  const windows: Array<{ windowId: string; panes: MuxTopologyPane[] }> = [];
  let activeWindowId: string | null = null;
  let known: boolean | null = null;
  const addPane = (windowId: string, kind: 'terminal' | 'agent', key: string, hostRef: string | null): MuxTopologyPane => {
    counter += 1;
    const pane: MuxTopologyPane = {
      sessionId: `ps-${counter}`, paneId: `pane-${counter}`, key, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24, kind, hostRef,
    };
    windows.find((w) => w.windowId === windowId)!.panes.push(pane);
    return pane;
  };
  const addWindow = (): string => {
    counter += 1;
    const windowId = `w-${counter}`;
    windows.push({ windowId, panes: [] });
    return windowId;
  };
  const snapshot = (): MuxTopologySnapshot => ({
    epoch: 'e', revision: 1, activeSessionId: windows.length ? 'logical-1' : null,
    sessions: windows.length
      ? [{
          sessionId: 'logical-1', windowOrder: windows.map((w) => w.windowId), activeWindowId,
          windows: windows.map((w) => ({ windowId: w.windowId, panes: [...w.panes], activePaneId: w.panes[0]?.paneId ?? null, zoomedPaneId: null, layout: null })),
        }]
      : [],
  });
  const calls = { create: [] as Array<Parameters<MuxAgentPaneApi['createAgentPane']>[0]>, destroy: [] as string[] };
  const api: MuxAgentPaneApi = {
    supported: () => known !== false,
    created: () => known === true,
    topology: async () => snapshot(),
    createAgentPane: async (req): Promise<AgentPanePlacement> => {
      calls.create.push(req);
      if (opts.unsupported) {
        known = false;
        throw new AgentPanesUnsupportedError();
      }
      known = true;
      let windowId: string;
      if (req.paneId) {
        windowId = windows.find((w) => w.panes.some((p) => p.paneId === req.paneId))!.windowId;
      } else {
        windowId = addWindow();
        activeWindowId = windowId; // the daemon activates a new window
      }
      const pane = addPane(windowId, 'agent', req.key, req.hostRef);
      return { sessionId: pane.sessionId, paneId: pane.paneId, logicalSessionId: 'logical-1', windowId };
    },
    destroyPane: async (sessionId) => {
      calls.destroy.push(sessionId);
      for (const w of windows) w.panes = w.panes.filter((p) => p.sessionId !== sessionId);
      for (let i = windows.length - 1; i >= 0; i--) if (!windows[i]!.panes.length) windows.splice(i, 1);
    },
    selectWindow: async (_s, windowId) => {
      activeWindowId = windowId;
    },
  };
  return {
    api, calls, snapshot,
    terminalWindow: (): string => {
      const id = addWindow();
      addPane(id, 'terminal', `term:${id}`, null);
      activeWindowId ??= id;
      return id;
    },
    agentPaneFor: (hostRef: string, windowId = addWindow()): MuxTopologyPane => addPane(windowId, 'agent', `agent:${hostRef.split('/')[1]}`, hostRef),
    setActive: (id: string) => {
      activeWindowId = id;
    },
    active: () => activeWindowId,
    agentPanes: () => windows.flatMap((w) => w.panes).filter((p) => p.kind === 'agent'),
  };
}

const host = (agentId: string): AgentHostInfo => ({ agentId, harness: 'claude', root: '/r', title: null, startedAt: null, sessionId: null });

function setup(
  daemon: ReturnType<typeof fakeDaemon> | null,
  live: string[],
  resume: ResumeFactsStore = memoryResumeFacts(),
  restoring?: (r: { projectId: string; agentId: string }) => boolean,
) {
  const hosts = { current: live.map(host) };
  const published: AgentPanesReport[] = [];
  const closeHost = vi.fn(async () => undefined);
  // False: the project's terminal backend is not the mux right now (the daemon and its panes are still there).
  const backend = { mux: true };
  const panes = new MuxAgentPanes({
    profileHash: () => PROFILE,
    mux: () => (backend.mux ? (daemon?.api ?? null) : null),
    hosts: async () => hosts.current,
    closeHost,
    publish: (r) => published.push(r),
    resume,
    ...(restoring ? { restoring } : {}),
  });
  return { panes, hosts, published, closeHost, resume, backend };
}
const ref = (agentId: string) => ({ projectId: 'p', agentId });

describe('host references', () => {
  it('round-trips and rejects unreadable ones', () => {
    expect(parseHostRef(hostRefOf(PROFILE, 'abc-12345678'))).toEqual({ profileHash: PROFILE, agentId: 'abc-12345678' });
    for (const bad of [null, '', 'noslash', '/x', 'x/']) expect(parseHostRef(bad)).toBeNull();
  });
});

describe('MAP4 (main half): reconcile reports alive and gone hosts in place', () => {
  it('shows a live host as live and a gone host as ended, never removing or converting the pane', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const alive = d.agentPaneFor(hostRefOf(PROFILE, 'alive-host-1'));
    const gone = d.agentPaneFor(hostRefOf(PROFILE, 'gone-host-01'));
    const { panes } = setup(d, ['alive-host-1']);
    const report = await panes.reconcile('p');
    expect(report.supported).toBe(true);
    expect(report.created).toEqual([]);
    expect(report.panes.map((p) => [p.agentId, p.state, p.paneId])).toEqual([
      ['alive-host-1', 'live', alive.paneId],
      ['gone-host-01', 'ended', gone.paneId],
    ]);
    // Same pane ids, still agent panes, nothing destroyed.
    expect(d.agentPanes().map((p) => p.paneId)).toEqual([alive.paneId, gone.paneId]);
    expect(d.calls.destroy).toEqual([]);
  });
});

describe('a pane whose session main is starting again (remembered sessions)', () => {
  it('is reported live, without a resume path, while its start is in flight; ended with it once that settled', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    d.agentPaneFor(hostRefOf(PROFILE, 'back-host-1'));
    const facts = memoryResumeFacts();
    facts.record('p', 'back-host-1', { harness: 'codex', cwd: '/r', sessionId: 'thread-1', conversed: true });
    let restoring = true;
    const { panes } = setup(d, [], facts, (r) => restoring && r.agentId === 'back-host-1');
    // Reported ended, its Resume would start a second process beside the start in flight.
    const during = await panes.reconcile('p');
    expect(during.panes.map((p) => [p.agentId, p.state, p.resume])).toEqual([['back-host-1', 'live', undefined]]);
    // No pane is created for it, and its facts are kept.
    expect(during.created).toEqual([]);
    expect(facts.get('p', 'back-host-1')).toMatchObject({ sessionId: 'thread-1' });
    restoring = false;
    const after = await panes.reconcile('p');
    expect(after.panes.map((p) => [p.agentId, p.state, p.resume?.sessionId])).toEqual([['back-host-1', 'ended', 'thread-1']]);
  });
});

describe('MAP8: reconcile is idempotent', () => {
  it('gives each unplaced live host exactly one pane in a new last window and none the second time', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    const { panes } = setup(d, ['host-aaaa-1', 'host-bbbb-2']);
    const one = await panes.reconcile('p');
    expect(one.created).toEqual(['host-aaaa-1', 'host-bbbb-2']);
    expect(d.snapshot().sessions[0]!.windowOrder).toHaveLength(3);
    expect(d.snapshot().sessions[0]!.windowOrder[0]).toBe(first);
    expect(d.agentPanes()).toHaveLength(2);
    const two = await panes.reconcile('p');
    expect(two.created).toEqual([]);
    expect(d.agentPanes()).toHaveLength(2);
    expect(d.calls.create).toHaveLength(2);
  });

  it('does not take over the window the user was looking at', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    d.setActive(first);
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    expect(d.active()).toBe(first);
  });

  it('a second restart (fresh coordinator over the same topology) adds none', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    await setup(d, ['host-aaaa-1']).panes.reconcile('p');
    const restarted = setup(d, ['host-aaaa-1']);
    expect((await restarted.panes.reconcile('p')).created).toEqual([]);
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('concurrent reconciles and a bind never double-place', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes } = setup(d, ['host-aaaa-1']);
    await Promise.all([panes.reconcile('p'), panes.reconcile('p'), panes.bind(ref('host-aaaa-1'))]);
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('ignores another profile\'s panes and gives its hosts nothing', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    d.agentPaneFor(hostRefOf(OTHER, 'other-host-1'));
    const { panes } = setup(d, ['host-aaaa-1']);
    const report = await panes.reconcile('p');
    expect(report.panes.map((p) => p.agentId)).toEqual(['host-aaaa-1']);
    expect(d.agentPanes()).toHaveLength(2);
    expect(d.calls.destroy).toEqual([]);
  });
});

describe('MAP16: app-first close and recreate', () => {
  it('a host that refuses to stop keeps its pane', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, closeHost } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    closeHost.mockRejectedValueOnce(new Error('the session refused to stop'));
    await expect(panes.close(ref('host-aaaa-1'))).rejects.toThrow('refused');
    expect(d.calls.destroy).toEqual([]);
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('stops the host first, then destroys the pane', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, closeHost, published } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const order: string[] = [];
    closeHost.mockImplementation(async () => {
      order.push('stop');
    });
    const destroy = d.api.destroyPane;
    d.api.destroyPane = async (id) => {
      order.push('destroy');
      return destroy(id);
    };
    await panes.close(ref('host-aaaa-1'));
    expect(order).toEqual(['stop', 'destroy']);
    expect(d.agentPanes()).toHaveLength(0);
    expect(published.at(-1)!.panes).toEqual([]);
  });

  it('a pane destroyed by anything else is recreated at the next reconcile for a live host only', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts } = setup(d, ['host-aaaa-1', 'host-bbbb-2']);
    await panes.reconcile('p');
    for (const p of d.agentPanes()) await d.api.destroyPane(p.sessionId); // CLI, or the app being down
    hosts.current = [host('host-aaaa-1')]; // host-bbbb-2 is gone too
    const report = await panes.reconcile('p');
    expect(report.created).toEqual(['host-aaaa-1']);
    expect(d.agentPanes().map((p) => p.hostRef)).toEqual([hostRefOf(PROFILE, 'host-aaaa-1')]);
  });

  it('another profile\'s host is left alone by a close of ours', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const theirs = d.agentPaneFor(hostRefOf(OTHER, 'other-host-1'));
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    await panes.close(ref('host-aaaa-1'));
    expect(d.agentPanes().map((p) => p.paneId)).toEqual([theirs.paneId]);
  });

  it('closing a session with no pane just closes it', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, closeHost } = setup(d, []);
    await panes.close(ref('host-aaaa-1'));
    expect(closeHost).toHaveBeenCalledOnce();
    expect(d.calls.destroy).toEqual([]);
  });
});

describe('MAP17: pending tabs, bind placement, no logical session', () => {
  it('binds nothing for a project that is not on the local mux, and reconcile reports unsupported', async () => {
    const { panes, published } = setup(null, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'));
    expect((await panes.reconcile('p'))).toEqual({ projectId: 'p', supported: false, canCreate: false, panes: [], created: [] });
    expect(published).toEqual([]);
  });

  it('creates a project\'s first agent pane with no logical session (the daemon creates it)', async () => {
    const d = fakeDaemon();
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'));
    expect(d.calls.create).toEqual([{ key: 'agent:host-aaaa-1', hostRef: hostRefOf(PROFILE, 'host-aaaa-1') }]);
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('places a split when the caller names a pane, and a new window otherwise; binding twice adds none', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const target = d.snapshot().sessions[0]!.windows[0]!.panes[0]!.paneId;
    const { panes } = setup(d, ['host-aaaa-1', 'host-bbbb-2']);
    await panes.bind(ref('host-aaaa-1'), { paneId: target, direction: 'vertical' });
    await panes.bind(ref('host-bbbb-2'));
    await panes.bind(ref('host-aaaa-1'), { paneId: target });
    expect(d.calls.create[0]).toMatchObject({ paneId: target, direction: 'vertical', key: 'agent:host-aaaa-1' });
    expect(d.calls.create[1]!.paneId).toBeUndefined();
    expect(d.calls.create).toHaveLength(2);
    expect(d.snapshot().sessions[0]!.windows[0]!.panes).toHaveLength(2);
  });

  it('a pane for a pending tab never exists: only started sessions are bound or reconciled', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes } = setup(d, []); // a pending tab has no host in the helper
    const report = await panes.reconcile('p');
    expect(report).toMatchObject({ supported: true, panes: [], created: [] });
    expect(d.agentPanes()).toHaveLength(0);
  });
});

describe('MAP7 (main half): a daemon without the operation', () => {
  it('bind and reconcile do nothing, fail nothing, and ask the daemon once', async () => {
    const d = fakeDaemon({ unsupported: true });
    d.terminalWindow();
    const { panes, published } = setup(d, ['host-aaaa-1']);
    await expect(panes.bind(ref('host-aaaa-1'))).resolves.toBeUndefined();
    const report = await panes.reconcile('p');
    expect(report).toEqual({ projectId: 'p', supported: false, canCreate: false, panes: [], created: [] });
    await panes.bind(ref('host-aaaa-1'));
    expect(d.calls.create).toHaveLength(1);
    expect(published).toEqual([]);
  });

  it('a stop still goes through the app unchanged', async () => {
    const d = fakeDaemon({ unsupported: true });
    d.terminalWindow();
    const { panes, closeHost } = setup(d, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'));
    await panes.close(ref('host-aaaa-1'));
    expect(closeHost).toHaveBeenCalledOnce();
  });
});

describe('a reconcile failure that is not "no agent panes" is not a report', () => {
  it('rejects and publishes nothing, so the renderer keeps its last report', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, published } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const before = published.length;
    d.api.topology = async () => {
      throw new Error('daemon busy');
    };
    await expect(panes.reconcile('p')).rejects.toThrow('daemon busy');
    expect(published).toHaveLength(before);
  });

  it('a create failing part way still gives the user back the window they were in', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    d.setActive(first);
    const { panes } = setup(d, ['host-aaaa-1', 'host-bbbb-2']);
    const create = d.api.createAgentPane;
    let n = 0;
    d.api.createAgentPane = async (req) => {
      n += 1;
      if (n === 2) throw new Error('disk full');
      return create(req);
    };
    await expect(panes.reconcile('p')).rejects.toThrow('disk full');
    expect(d.agentPanes()).toHaveLength(1);
    expect(d.active()).toBe(first);
  });
});

describe('bind with a split target that is gone', () => {
  it('places the session in a new window instead (checked against a fresh topology)', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'), { paneId: 'pane-gone', direction: 'horizontal' });
    expect(d.calls.create).toEqual([{ key: 'agent:host-aaaa-1', hostRef: hostRefOf(PROFILE, 'host-aaaa-1') }]);
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('a target that went between the read and the create: one retry in a new window, never two panes', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const target = d.snapshot().sessions[0]!.windows[0]!.panes[0]!;
    const { panes } = setup(d, ['host-aaaa-1']);
    const create = d.api.createAgentPane;
    d.api.createAgentPane = async (req) => {
      if (req.paneId) {
        await d.api.destroyPane(target.sessionId); // the terminal pane closed meanwhile
        throw new Error('mux pane not found');
      }
      return create(req);
    };
    await panes.bind(ref('host-aaaa-1'), { paneId: target.paneId });
    expect(d.agentPanes()).toHaveLength(1);
  });
});

describe('canCreate: the "beside this pane" action needs proof the daemon has agent panes', () => {
  it('is false until the daemon created one or the topology holds one', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes } = setup(d, []);
    expect((await panes.reconcile('p')).canCreate).toBe(false);
    d.agentPaneFor(hostRefOf(OTHER, 'other-host-1'));
    expect((await setup(d, []).panes.reconcile('p')).canCreate).toBe(true);
    const e = fakeDaemon();
    e.terminalWindow();
    const fresh = setup(e, ['host-aaaa-1']);
    expect((await fresh.panes.reconcile('p')).canCreate).toBe(true); // it just created one
  });
});

describe('MAP4: resume facts of an ended pane survive an app restart and a helper loss', () => {
  const codex = (agentId: string, sessionId: string | null): AgentHostInfo => ({
    agentId, harness: 'codex', root: '/work/repo', title: null, startedAt: null, sessionId,
  });

  it('records them at the start, takes the harness session id once reported, and returns them for an ended pane', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts } = setup(d, []);
    hosts.current = [codex('host-aaaa-1', null)];
    await panes.bind(ref('host-aaaa-1'), undefined, { harness: 'codex', cwd: '/work/repo', sessionId: null });
    // Codex has its thread id only later.
    panes.noteSession(ref('host-aaaa-1'), 'thread-1234567890');
    // A listing that has no id yet never erases the known one.
    await panes.reconcile('p');
    hosts.current = []; // the helper lost the session
    const report = await panes.reconcile('p');
    expect(report.panes).toEqual([
      expect.objectContaining({
        agentId: 'host-aaaa-1',
        state: 'ended',
        resume: { harness: 'codex', cwd: '/work/repo', sessionId: 'thread-1234567890' },
      }),
    ]);
  });

  it('a live pane carries none; an agent without a pane is never recorded', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, resume } = setup(d, ['host-aaaa-1']);
    const report = await panes.reconcile('p');
    expect(report.panes[0]).not.toHaveProperty('resume');
    panes.noteSession(ref('host-nopane-1'), 'thread-1234567890');
    expect(resume.get('p', 'host-nopane-1')).toBeNull();
  });

  it('is read back by a fresh app run from the file (restart), and only this profile\'s part', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resume-facts-'));
    try {
      const file = join(dir, 'agent-pane-resume.json');
      const d = fakeDaemon();
      d.terminalWindow();
      const first = setup(d, ['host-aaaa-1'], fileResumeFacts(() => file, () => PROFILE));
      first.hosts.current = [{ ...host('host-aaaa-1'), sessionId: 'claude-session-1' }];
      await first.panes.reconcile('p');
      fileResumeFacts(() => file, () => OTHER).record('p', 'host-aaaa-1', { harness: 'codex', cwd: '/x', sessionId: null });
      // App restart: a new coordinator over the same file, and the helper no longer lists the session.
      const restarted = setup(d, [], fileResumeFacts(() => file, () => PROFILE));
      const report = await restarted.panes.reconcile('p');
      expect(report.panes[0]).toMatchObject({ state: 'ended', resume: { harness: 'claude', cwd: '/r', sessionId: 'claude-session-1' } });
      expect(JSON.parse(readFileSync(file, 'utf8')).profiles[OTHER].p['host-aaaa-1'].harness).toBe('codex');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unreadable file reads as empty and nothing invalid is ever returned', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resume-facts-'));
    try {
      const file = join(dir, 'agent-pane-resume.json');
      writeFileSync(file, '{not json');
      const store = fileResumeFacts(() => file, () => PROFILE);
      expect(store.agents('p')).toEqual([]);
      writeFileSync(file, JSON.stringify({ version: 1, profiles: { [PROFILE]: { p: {
        a: { harness: 'sh', cwd: '/r', sessionId: null },
        b: { harness: 'claude', cwd: 'relative', sessionId: null },
        c: { harness: 'claude', cwd: '/r', sessionId: 'bad id;rm' },
      } } } }));
      const reread = fileResumeFacts(() => file, () => PROFILE);
      expect(reread.agents('p')).toEqual(['c']);
      expect(reread.get('p', 'c')).toEqual({ harness: 'claude', cwd: '/r', sessionId: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is removed when the pane is closed, and kept when the pane could not be destroyed', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, resume } = setup(d, ['host-aaaa-1', 'host-bbbb-2']);
    await panes.reconcile('p');
    expect(resume.agents('p').sort()).toEqual(['host-aaaa-1', 'host-bbbb-2']);
    await panes.close(ref('host-aaaa-1'));
    expect(resume.agents('p')).toEqual(['host-bbbb-2']);
    d.api.destroyPane = async () => {
      throw new Error('daemon busy');
    };
    await panes.close(ref('host-bbbb-2'));
    expect(resume.agents('p')).toEqual(['host-bbbb-2']);
  });

  it('is pruned at reconcile once neither a pane nor a session is left', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, resume } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    expect(resume.agents('p')).toEqual(['host-aaaa-1']);
    for (const p of d.agentPanes()) await d.api.destroyPane(p.sessionId); // destroyed from the CLI
    hosts.current = [];
    await panes.reconcile('p');
    expect(resume.agents('p')).toEqual([]);
  });
});

describe('bind into a new window keeps the window the user was in (strip and panel agree)', () => {
  it('restores the active window the daemon moved to the new agent window', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    const second = d.terminalWindow();
    d.setActive(second);
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'));
    expect(d.agentPanes()).toHaveLength(1);
    expect(d.active()).toBe(second);
    expect(first).not.toBe(second);
  });

  it('never reverts a window the user switched to while the create was in flight', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    const second = d.terminalWindow();
    d.setActive(second);
    const { panes } = setup(d, ['host-aaaa-1']);
    const create = d.api.createAgentPane;
    d.api.createAgentPane = async (req) => {
      const placement = await create(req);
      // The daemon activated the new window; the user then picked another one before the restore ran.
      d.setActive(first);
      return placement;
    };
    await panes.bind(ref('host-aaaa-1'));
    expect(d.active()).toBe(first);
  });

  it('also when a gone split target sent the agent to a new window', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    d.setActive(first);
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'), { paneId: 'pane-gone' });
    expect(d.active()).toBe(first);
  });

  it('a split stays where the daemon put it (the window does not change)', async () => {
    const d = fakeDaemon();
    const first = d.terminalWindow();
    d.terminalWindow();
    d.setActive(first);
    const target = d.snapshot().sessions[0]!.windows[0]!.panes[0]!.paneId;
    const { panes } = setup(d, ['host-aaaa-1']);
    const select = vi.spyOn(d.api, 'selectWindow');
    await panes.bind(ref('host-aaaa-1'), { paneId: target });
    expect(select).not.toHaveBeenCalled();
  });
});

describe('a close whose pane could not be destroyed', () => {
  it('publishes a report without the agent, and the next reconcile destroys the pane', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, published, resume, hosts } = setup(d, ['host-aaaa-1']);
    await panes.bind(ref('host-aaaa-1'), undefined, { harness: 'claude', cwd: '/r', sessionId: null });
    const destroy = d.api.destroyPane;
    d.api.destroyPane = async () => {
      throw new Error('daemon busy');
    };
    const before = published.length;
    await panes.close(ref('host-aaaa-1'));
    expect(published.length).toBe(before + 1);
    expect(published.at(-1)!.panes).toEqual([]);
    expect(d.agentPanes()).toHaveLength(1);
    expect(resume.isClosed('p', 'host-aaaa-1')).toBe(true);
    d.api.destroyPane = destroy;
    // The helper no longer lists the stopped session.
    hosts.current = [];
    const report = await panes.reconcile('p');
    expect(report.panes).toEqual([]);
    expect(d.agentPanes()).toHaveLength(0);
    expect(resume.agents('p')).toEqual([]);
  });

  it('a failed topology read after the stop still leaves the agent out of later reports', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, resume } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const topology = d.api.topology;
    d.api.topology = async () => {
      throw new Error('daemon busy');
    };
    await panes.close(ref('host-aaaa-1'));
    expect(resume.isClosed('p', 'host-aaaa-1')).toBe(true);
    d.api.topology = topology;
    hosts.current = [];
    const report = await panes.reconcile('p');
    expect(report.panes.map((p) => p.agentId)).toEqual([]);
    expect(d.agentPanes()).toHaveLength(0);
  });
});

describe('the Sessions dialog destroys an agent pane only when main says it may', () => {
  /** The provider's Sessions surface over the stand-in daemon. */
  const sessionsOf = (d: ReturnType<typeof fakeDaemon>) => ({
    listMuxSessions: async () =>
      d.snapshot().sessions.flatMap((s) => s.windows.flatMap((w) => w.panes.map((p) => ({ sessionId: p.sessionId, kind: p.kind, hostRef: p.hostRef }) as never))),
    destroyMuxSession: vi.fn((sessionId: string) => d.api.destroyPane(sessionId)),
  });

  it('refuses this profile\'s pane while its agent is live, or ended but not closed here', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const target = sessionsOf(d);
    const mine = d.agentPanes()[0]!.sessionId;
    await expect(destroyMuxSessionChecked(target, panes, 'p', mine)).rejects.toThrow(/still running/);
    hosts.current = [];
    await expect(destroyMuxSessionChecked(target, panes, 'p', mine)).rejects.toThrow(/not closed/);
    expect(target.destroyMuxSession).not.toHaveBeenCalled();
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('removes another profile\'s pane, a terminal pane, and this profile\'s pane closed here but not destroyed', async () => {
    const d = fakeDaemon();
    const term = d.terminalWindow();
    const theirs = d.agentPaneFor(hostRefOf(OTHER, 'other-host-1'));
    const { panes, hosts } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const target = sessionsOf(d);
    await destroyMuxSessionChecked(target, panes, 'p', theirs.sessionId);
    const destroy = d.api.destroyPane;
    d.api.destroyPane = async () => {
      throw new Error('daemon busy');
    };
    await panes.close(ref('host-aaaa-1'));
    d.api.destroyPane = destroy;
    hosts.current = [];
    const mine = d.agentPanes().find((p) => p.hostRef === hostRefOf(PROFILE, 'host-aaaa-1'))!.sessionId;
    await destroyMuxSessionChecked(target, panes, 'p', mine);
    const termPane = d.snapshot().sessions[0]!.windows.find((w) => w.windowId === term)!.panes[0]!.sessionId;
    await destroyMuxSessionChecked(target, panes, 'p', termPane);
    expect(target.destroyMuxSession.mock.calls.map(([id]) => id)).toEqual([theirs.sessionId, mine, termPane]);
  });

  it('fails closed when the helper cannot be read', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const failing = new MuxAgentPanes({
      profileHash: () => PROFILE, mux: () => d.api, closeHost: async () => undefined, publish: () => undefined,
      hosts: async () => {
        throw new Error('helper unavailable');
      },
    });
    const target = sessionsOf(d);
    await expect(destroyMuxSessionChecked(target, failing, 'p', d.agentPanes()[0]!.sessionId)).rejects.toThrow(/helper unavailable/);
    expect(target.destroyMuxSession).not.toHaveBeenCalled();
  });

  it('refuses a pane the fresh listing does not contain, and one whose listing fails', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const mine = d.agentPanes()[0]!.sessionId;
    // A provider whose mux is not open lists nothing, though its destroy would still reach the daemon.
    const empty = { ...sessionsOf(d), listMuxSessions: async () => [] };
    await expect(destroyMuxSessionChecked(empty, panes, 'p', mine)).rejects.toThrow(/not in the current session list/);
    expect(empty.destroyMuxSession).not.toHaveBeenCalled();
    const unreadable = {
      ...sessionsOf(d),
      listMuxSessions: async () => {
        throw new Error('mux unavailable');
      },
    };
    await expect(destroyMuxSessionChecked(unreadable, panes, 'p', mine)).rejects.toThrow(/mux unavailable/);
    expect(unreadable.destroyMuxSession).not.toHaveBeenCalled();
    expect(d.agentPanes()).toHaveLength(1);
  });
});

describe('the terminal panel destroys a whole mux window only when each agent pane in it may go', () => {
  /** The provider's window surface over the stand-in daemon: destroying a window removes all of its panes. */
  const windowsOf = (d: ReturnType<typeof fakeDaemon>) => ({
    listMuxTopology: async () => d.snapshot(),
    destroyMuxWindow: vi.fn(async (_sessionId: string, windowId: string) => {
      const window = d.snapshot().sessions[0]!.windows.find((w) => w.windowId === windowId)!;
      for (const pane of window.panes) await d.api.destroyPane(pane.sessionId);
      return d.snapshot();
    }),
  });
  const windowOf = (d: ReturnType<typeof fakeDaemon>, sessionId: string): string =>
    d.snapshot().sessions[0]!.windows.find((w) => w.panes.some((p) => p.sessionId === sessionId))!.windowId;

  it('refuses a window holding a live agent pane of this profile, or one ended but not closed here', async () => {
    const d = fakeDaemon();
    const term = d.terminalWindow();
    const { panes, hosts } = setup(d, ['host-aaaa-1']);
    // The agent is a split of the terminal window: the window is not agent-only, the agent pane still decides.
    const termPane = d.snapshot().sessions[0]!.windows.find((w) => w.windowId === term)!.panes[0]!.paneId;
    await panes.bind(ref('host-aaaa-1'), { paneId: termPane });
    expect(windowOf(d, d.agentPanes()[0]!.sessionId)).toBe(term);
    const target = windowsOf(d);
    await expect(destroyMuxWindowChecked(target, panes, 'p', 'logical-1', term)).rejects.toThrow(/still running/);
    hosts.current = [];
    await expect(destroyMuxWindowChecked(target, panes, 'p', 'logical-1', term)).rejects.toThrow(/not closed/);
    expect(target.destroyMuxWindow).not.toHaveBeenCalled();
    expect(d.agentPanes()).toHaveLength(1);
  });

  it('destroys a terminal-only window, and one whose agent pane is another profile\'s', async () => {
    const d = fakeDaemon();
    const term = d.terminalWindow();
    const theirs = d.agentPaneFor(hostRefOf(OTHER, 'other-host-1'));
    const { panes } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const target = windowsOf(d);
    const theirsWindow = windowOf(d, theirs.sessionId);
    await destroyMuxWindowChecked(target, panes, 'p', 'logical-1', term);
    await destroyMuxWindowChecked(target, panes, 'p', 'logical-1', theirsWindow);
    expect(target.destroyMuxWindow.mock.calls.map(([, windowId]) => windowId)).toEqual([term, theirsWindow]);
    // The live agent of this profile keeps its pane.
    expect(d.agentPanes().map((p) => p.hostRef)).toEqual([hostRefOf(PROFILE, 'host-aaaa-1')]);
  });

  it('fails closed when the topology cannot be read or does not contain the window', async () => {
    const d = fakeDaemon();
    const term = d.terminalWindow();
    const { panes } = setup(d, []);
    const unreadable = {
      ...windowsOf(d),
      listMuxTopology: async (): Promise<MuxTopologySnapshot> => {
        throw new Error('mux unavailable');
      },
    };
    await expect(destroyMuxWindowChecked(unreadable, panes, 'p', 'logical-1', term)).rejects.toThrow(/mux unavailable/);
    expect(unreadable.destroyMuxWindow).not.toHaveBeenCalled();
    const target = windowsOf(d);
    await expect(destroyMuxWindowChecked(target, panes, 'p', 'logical-1', 'w-gone')).rejects.toThrow(/not in the current topology/);
    expect(target.destroyMuxWindow).not.toHaveBeenCalled();
  });

  it('leaves the app\'s own close of an agent (its tab) working: that destroys the pane by its own route', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, closeHost } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    const target = windowsOf(d);
    const window = windowOf(d, d.agentPanes()[0]!.sessionId);
    await expect(destroyMuxWindowChecked(target, panes, 'p', 'logical-1', window)).rejects.toThrow(/still running/);
    await panes.close(ref('host-aaaa-1'));
    hosts.current = [];
    expect(closeHost).toHaveBeenCalledOnce();
    expect(d.agentPanes()).toHaveLength(0);
    expect(target.destroyMuxWindow).not.toHaveBeenCalled();
  });
});

describe('a close whose topology read fails', () => {
  it('publishes the last report without the closed agent, keeping the others', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, published } = setup(d, ['host-aaaa-1', 'host-bbbb-1']);
    await panes.reconcile('p');
    expect(published.at(-1)!.panes.map((p) => p.agentId).sort()).toEqual(['host-aaaa-1', 'host-bbbb-1']);
    d.api.topology = async () => {
      throw new Error('daemon busy');
    };
    const before = published.length;
    await panes.close(ref('host-aaaa-1'));
    expect(published.length).toBe(before + 1);
    expect(published.at(-1)!.panes.map((p) => p.agentId)).toEqual(['host-bbbb-1']);
    expect(published.at(-1)!.supported).toBe(true);
  });

  it.each([
    ['the project\'s connection ended', async (ctx: { panes: MuxAgentPanes }) => ctx.panes.forgetProject('p')],
    [
      'a later reconcile failed',
      async (ctx: { panes: MuxAgentPanes; hosts: { current: AgentHostInfo[] } }) => {
        const live = ctx.hosts.current;
        // An unreadable helper answer: the reconcile fails part way.
        ctx.hosts.current = null as unknown as AgentHostInfo[];
        await expect(ctx.panes.reconcile('p')).rejects.toThrow();
        ctx.hosts.current = live;
      },
    ],
    [
      'a later reconcile answered unsupported',
      async (ctx: { panes: MuxAgentPanes; backend: { mux: boolean } }) => {
        ctx.backend.mux = false;
        expect((await ctx.panes.reconcile('p')).supported).toBe(false);
        ctx.backend.mux = true;
      },
    ],
  ] as const)('never re-publishes a report it can no longer vouch for: %s', async (_case, invalidate) => {
    const d = fakeDaemon();
    d.terminalWindow();
    const ctx = setup(d, ['host-aaaa-1', 'host-bbbb-1']);
    await ctx.panes.reconcile('p');
    await invalidate(ctx);
    d.api.topology = async () => {
      throw new Error('daemon busy');
    };
    const before = ctx.published.length;
    await ctx.panes.close(ref('host-aaaa-1'));
    expect(ctx.published.length).toBe(before);
  });

  it('retries the destroy shortly (bounded) instead of leaving an empty pane until the next connect', async () => {
    vi.useFakeTimers();
    try {
      const d = fakeDaemon();
      d.terminalWindow();
      const { panes, published, hosts } = setup(d, ['host-aaaa-1']);
      await panes.reconcile('p');
      const topology = d.api.topology;
      d.api.topology = async () => {
        throw new Error('daemon busy');
      };
      await panes.close(ref('host-aaaa-1'));
      hosts.current = [];
      expect(d.agentPanes()).toHaveLength(1);
      // Still failing at the first retry: a later one is scheduled.
      await vi.advanceTimersByTimeAsync(CLOSED_PANE_RETRY_MS[0]!);
      expect(d.agentPanes()).toHaveLength(1);
      d.api.topology = topology;
      const before = published.length;
      await vi.advanceTimersByTimeAsync(CLOSED_PANE_RETRY_MS[1]!);
      expect(d.agentPanes()).toHaveLength(0);
      expect(published.length).toBe(before + 1);
      // Nothing left: no further retry runs.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(published.length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after the bounded retries (the next reconcile still destroys the pane)', async () => {
    vi.useFakeTimers();
    try {
      const d = fakeDaemon();
      d.terminalWindow();
      const { panes, hosts } = setup(d, ['host-aaaa-1']);
      await panes.reconcile('p');
      const destroy = d.api.destroyPane;
      let attempts = 0;
      d.api.destroyPane = async () => {
        attempts += 1;
        throw new Error('daemon busy');
      };
      await panes.close(ref('host-aaaa-1'));
      hosts.current = [];
      await vi.advanceTimersByTimeAsync(120_000);
      expect(attempts).toBe(1 + CLOSED_PANE_RETRY_MS.length);
      d.api.destroyPane = destroy;
      await panes.reconcile('p');
      expect(d.agentPanes()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('closing an agent while the backend is not the mux', () => {
  it('ends cleanly: back on the mux the pane is destroyed, not shown ended', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, backend, closeHost } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    backend.mux = false;
    await panes.close(ref('host-aaaa-1'));
    expect(closeHost).toHaveBeenCalledOnce();
    expect(d.agentPanes()).toHaveLength(1);
    backend.mux = true;
    hosts.current = [];
    const report = await panes.reconcile('p');
    expect(report.panes).toEqual([]);
    expect(d.agentPanes()).toHaveLength(0);
  });

  it('a lost host (never closed) still reads ended, and another profile\'s pane is untouched', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const theirs = d.agentPaneFor(hostRefOf(OTHER, 'other-host-1'));
    const { panes, hosts } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    hosts.current = [];
    const report = await panes.reconcile('p');
    expect(report.panes.map((p) => [p.agentId, p.state])).toEqual([['host-aaaa-1', 'ended']]);
    expect(d.agentPanes().map((p) => p.paneId)).toContain(theirs.paneId);
    expect(d.calls.destroy).toEqual([]);
  });
});

describe('a turn sent from the app', () => {
  it('marks the facts conversed (kept across later listings), only for a placed agent', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, resume } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p');
    expect(resume.get('p', 'host-aaaa-1')?.conversed).toBeUndefined();
    panes.noteTurn(ref('host-aaaa-1'));
    await panes.reconcile('p');
    hosts.current = [];
    const report = await panes.reconcile('p');
    expect(report.panes[0]!.resume).toMatchObject({ conversed: true });
    panes.noteTurn(ref('host-nopane-1'));
    expect(resume.get('p', 'host-nopane-1')).toBeNull();
  });

  it('a resume carries conversed only from the resumed session\'s own facts, never from the resume id alone', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, resume } = setup(d, ['host-talk-1', 'host-mute-1']);
    await panes.reconcile('p');
    resume.record('p', 'host-talk-1', { harness: 'claude', cwd: '/r', sessionId: 'session-talked1' });
    resume.record('p', 'host-mute-1', { harness: 'claude', cwd: '/r', sessionId: 'session-silent1' });
    panes.noteTurn(ref('host-talk-1'));
    hosts.current = [];
    const ended = await panes.reconcile('p');
    const paneOf = (agentId: string) => ended.panes.find((p) => p.agentId === agentId)!.paneId;

    // "Try to resume" of an ended pane that never saw a turn: the new session is not conversed.
    await panes.bind(ref('host-new-1'), { paneId: paneOf('host-mute-1') }, { harness: 'claude', cwd: '/r', sessionId: 'session-silent1', conversed: true });
    expect(resume.get('p', 'host-new-1')?.conversed).toBeUndefined();
    // Resume of the pane that had a conversation: carried over.
    await panes.bind(ref('host-new-2'), { paneId: paneOf('host-talk-1') }, { harness: 'claude', cwd: '/r', sessionId: 'session-talked1' });
    expect(resume.get('p', 'host-new-2')?.conversed).toBe(true);
    // A resume id no placed agent ran (e.g. from the harness's own list): not claimed.
    await panes.bind(ref('host-new-3'), undefined, { harness: 'claude', cwd: '/r', sessionId: 'session-unknown' });
    expect(resume.get('p', 'host-new-3')?.conversed).toBeUndefined();
  });
});

describe("the project's memory of its agent tabs lives in the same entries (restore.ts)", () => {
  const facts = { harness: 'codex' as const, cwd: '/r', sessionId: 'thread-0001' };

  it('a reconcile keeps a remembered tab that has neither a pane nor a session (its broker ended), and prunes one that is not a tab', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, hosts, resume } = setup(d, ['host-aaaa-1', 'host-bbbb-2']);
    await panes.reconcile('p');
    resume.openTab('p', 'host-aaaa-1', facts); // main remembers a tab for the first only
    for (const p of d.agentPanes()) await d.api.destroyPane(p.sessionId);
    hosts.current = [];
    await panes.reconcile('p');
    expect(resume.agents('p')).toEqual(['host-aaaa-1']);
    expect(resume.tabs('p').map((t) => [t.agentId, t.sessionId])).toEqual([['host-aaaa-1', 'thread-0001']]);
  });

  it('a close off the mux forgets an agent that never had a pane, and only marks closed one that may still have one', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, backend, resume } = setup(d, ['host-aaaa-1']);
    await panes.reconcile('p'); // host-aaaa-1 has a pane on the mux
    resume.openTab('p', 'host-aaaa-1', facts);
    resume.openTab('p', 'host-cccc-3', facts); // a tab of a project that is not on the mux: never placed
    backend.mux = false;
    await panes.close(ref('host-cccc-3'));
    await panes.close(ref('host-aaaa-1'));
    expect(resume.entry('p', 'host-cccc-3')).toBeNull();
    // Its pane is still on the mux: the mark stays until the next reconcile there destroys it. The tab is gone.
    expect(resume.isClosed('p', 'host-aaaa-1')).toBe(true);
    expect(resume.tabs('p')).toEqual([]);
  });

  it('the harness session id reaches a remembered tab that has no pane (a project off the mux)', () => {
    const { panes, resume } = setup(null, []);
    resume.openTab('p', 'host-aaaa-1', { harness: 'codex', cwd: '/r', sessionId: null });
    panes.noteSession(ref('host-aaaa-1'), 'thread-0002');
    panes.noteSession(ref('host-none-9'), 'thread-0003'); // not remembered: nothing is recorded for it
    expect(resume.tabs('p').map((t) => [t.agentId, t.sessionId])).toEqual([['host-aaaa-1', 'thread-0002']]);
    expect(resume.agents('p')).toEqual(['host-aaaa-1']);
  });
});

describe('an agent whose window moved to another project', () => {
  it("its pane here is never reported and the next reconcile destroys it; the session is never stopped", async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    d.agentPaneFor(hostRefOf(PROFILE, 'a-moved'));
    d.agentPaneFor(hostRefOf(PROFILE, 'a-stays'));
    const moved = new Set(['a-moved']);
    const published: AgentPanesReport[] = [];
    const closeHost = vi.fn(async () => undefined);
    const resume = memoryResumeFacts();
    resume.openTab('p', 'a-stays', { harness: 'claude', cwd: '/r', sessionId: null });
    const panes = new MuxAgentPanes({
      profileHash: () => PROFILE,
      mux: () => d.api,
      // The moved agent is no longer this project's (its record says so): the manager lists only the other.
      hosts: async () => [host('a-stays')],
      closeHost,
      publish: (r) => published.push(r),
      resume,
      movedAway: (projectId, agentId) => projectId === 'p' && moved.has(agentId),
    });
    const report = await panes.reconcile('p');
    expect(report.panes.map((p) => p.agentId)).toEqual(['a-stays']);
    expect(d.agentPanes().map((p) => p.key)).toEqual(['agent:a-stays']);
    expect(closeHost).not.toHaveBeenCalled();
    // The stayed agent's tab memory is untouched.
    expect(resume.tabs('p').map((t) => t.agentId)).toEqual(['a-stays']);
  });

  it('destroying its old pane never forgets tab memory under this project (a forget would tell the registry the tab is gone)', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    d.agentPaneFor(hostRefOf(PROFILE, 'a-moved'));
    const resume = memoryResumeFacts();
    // Memory still names the agent here (it is the record that says it moved): it must survive the destroy.
    resume.openTab('p', 'a-moved', { harness: 'claude', cwd: '/r', sessionId: 'sess-1' });
    const panes = new MuxAgentPanes({
      profileHash: () => PROFILE,
      mux: () => d.api,
      hosts: async () => [],
      closeHost: vi.fn(async () => undefined),
      publish: () => undefined,
      resume,
      movedAway: (_p, agentId) => agentId === 'a-moved',
    });
    await panes.reconcile('p');
    expect(d.agentPanes()).toEqual([]);
    expect(resume.agents('p')).toEqual(['a-moved']);
  });
});

describe('an agent whose window moved, when its old pane cannot be destroyed', () => {
  it('is still never reported here', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    d.agentPaneFor(hostRefOf(PROFILE, 'a-moved'));
    const api = { ...d.api, destroyPane: async () => { throw new Error('daemon refused'); } };
    const panes = new MuxAgentPanes({
      profileHash: () => PROFILE,
      mux: () => api,
      hosts: async () => [],
      closeHost: vi.fn(async () => undefined),
      publish: () => undefined,
      resume: memoryResumeFacts(),
      movedAway: (_p, agentId) => agentId === 'a-moved',
    });
    const report = await panes.reconcile('p');
    expect(report.panes).toEqual([]);
    expect(d.agentPanes().map((p) => p.key)).toEqual(['agent:a-moved']);
  });
});

describe('an agent on another host than the project folder’s is a tab only: no pane, its facts in that host’s memory', () => {
  /** `far-aaaa-1` runs on another host (its own tab memory); every other agent on the project folder's. */
  function awaySetup(d: ReturnType<typeof fakeDaemon>) {
    const home = memoryResumeFacts();
    const far = memoryResumeFacts();
    const closeHost = vi.fn(async () => undefined);
    const published: AgentPanesReport[] = [];
    const panes = new MuxAgentPanes({
      profileHash: () => PROFILE,
      mux: () => d.api,
      // The project's pane listing is the project folder's host only.
      hosts: async () => [host('near-aaaa-1')],
      closeHost,
      publish: (r) => published.push(r),
      resume: home,
      awayFacts: (r) => (r.agentId === 'far-aaaa-1' ? far : null),
    });
    return { panes, home, far, closeHost, published };
  }
  const facts = { harness: 'codex' as const, cwd: '/srv/app', sessionId: null };

  it('bind places nothing on the project’s mux for it, with or without a split target', async () => {
    const d = fakeDaemon();
    const w = d.terminalWindow();
    const { panes } = awaySetup(d);
    await panes.bind(ref('far-aaaa-1'), undefined, facts);
    await panes.bind(ref('far-aaaa-1'), { paneId: d.snapshot().sessions[0]!.windows.find((x) => x.windowId === w)!.panes[0]!.paneId }, facts);
    expect(d.calls.create).toEqual([]);
    expect(d.agentPanes()).toEqual([]);
    // One on the project folder's host is placed as before.
    await panes.bind(ref('near-aaaa-1'), undefined, { ...facts, cwd: '/r' });
    expect(d.calls.create).toHaveLength(1);
    expect(d.agentPanes().map((p) => p.hostRef)).toEqual([hostRefOf(PROFILE, 'near-aaaa-1')]);
  });

  it('its session id and its first turn are noted in THAT host’s memory, never the project folder’s', () => {
    const d = fakeDaemon();
    const { panes, home, far } = awaySetup(d);
    far.openTab('p', 'far-aaaa-1', { ...facts, title: 'Far work' }, 'new');
    panes.noteSession(ref('far-aaaa-1'), 'thread-far-0001');
    panes.noteTurn(ref('far-aaaa-1'));
    expect(far.entry('p', 'far-aaaa-1')).toMatchObject({ sessionId: 'thread-far-0001', conversed: true });
    expect(home.agents('p')).toEqual([]);
  });

  it('a reconcile neither places it nor prunes it: its entry is not the project folder’s to judge', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, far } = awaySetup(d);
    far.openTab('p', 'far-aaaa-1', { ...facts, title: 'Far work' }, 'new');
    const report = await panes.reconcile('p');
    expect(report.panes.map((p) => p.agentId)).toEqual(['near-aaaa-1']);
    expect(d.agentPanes().map((p) => p.hostRef)).toEqual([hostRefOf(PROFILE, 'near-aaaa-1')]);
    expect(far.entry('p', 'far-aaaa-1')).toMatchObject({ tab: true });
  });

  it('close stops the session first, then removes its entry from that host’s memory; no pane is looked for or destroyed', async () => {
    const d = fakeDaemon();
    d.terminalWindow();
    const { panes, home, far, closeHost } = awaySetup(d);
    await panes.reconcile('p');
    far.openTab('p', 'far-aaaa-1', { ...facts, title: 'Far work' }, 'new');
    const order: string[] = [];
    closeHost.mockImplementation(async () => {
      order.push(`stop (entry ${far.entry('p', 'far-aaaa-1') ? 'kept' : 'gone'})`);
    });
    await panes.close(ref('far-aaaa-1'));
    expect(order).toEqual(['stop (entry kept)']);
    expect(far.entry('p', 'far-aaaa-1')).toBeNull();
    expect(d.calls.destroy).toEqual([]);
    // The project folder's agent and its pane are untouched.
    expect(d.agentPanes()).toHaveLength(1);
    expect(home.agents('p')).toEqual(['near-aaaa-1']);
  });

  it('a session that refuses to stop keeps its entry (and so its tab)', async () => {
    const d = fakeDaemon();
    const { panes, far, closeHost } = awaySetup(d);
    far.openTab('p', 'far-aaaa-1', { ...facts, title: 'Far work' }, 'new');
    closeHost.mockRejectedValueOnce(new Error('the session refused to stop'));
    await expect(panes.close(ref('far-aaaa-1'))).rejects.toThrow('refused');
    expect(far.entry('p', 'far-aaaa-1')).toMatchObject({ tab: true });
  });
});

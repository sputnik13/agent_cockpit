// @vitest-environment node
/**
 * Projects as names over fakes: a name-only create, a delete whose disposition is explicit and that
 * deletes nothing while a window remains, merge as delete-with-move, and the orphan notice.
 */
import { describe, expect, it } from 'vitest';
import type { WindowMoveRequest, WindowMoveResult } from '@shared/windows';
import type { WindowRecord } from '../store/windows';
import {
  acknowledgeOrphans,
  createNameOnlyProject,
  deleteProject,
  forgetOrphan,
  listOrphans,
  mergeProjects,
  renameProject,
  type ProjectLifecycleDeps,
  type ProjectWindow,
} from './projectLifecycle';

const orphan = (id: string, projectId = 'p-gone'): WindowRecord => ({
  id,
  projectId,
  kind: 'agent',
  hostId: 'local',
  conn: null,
  directory: '/w',
  locationRoot: null,
  backendRef: null,
  harness: 'claude',
  title: 'T',
  sortHint: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  closedAt: null,
});

function rig(over: {
  windows?: ProjectWindow[];
  windowsFail?: boolean;
  refuse?: (req: WindowMoveRequest) => WindowMoveResult | null;
  closeFails?: string[];
  memoryFails?: string[];
  records?: Record<string, number>;
} = {}) {
  const calls: string[] = [];
  const listed = new Set(['p-a', 'p-b']);
  const nameOnly = new Set(['p-n']);
  let ack = new Set<string>();
  const orphans = [orphan('agent-o1'), orphan('agent-o2')];
  const deps: ProjectLifecycleDeps = {
    isListed: (p) => listed.has(p),
    isNameOnly: (p) => nameOnly.has(p),
    createNameOnly: (label) => {
      calls.push(`create ${label}`);
      return { id: 'p-new', label, sortOrder: 3 };
    },
    listNameOnly: () => [],
    removeNameOnly: (p) => {
      calls.push(`remove-name ${p}`);
      nameOnly.delete(p);
    },
    rename: (p, label) => {
      if (!listed.has(p) && !nameOnly.has(p)) return false;
      calls.push(`rename ${p} ${label}`);
      return true;
    },
    openRecordCount: (p) => over.records?.[p] ?? 0,
    removeListed: async (p) => {
      calls.push(`remove ${p}`);
      listed.delete(p);
    },
    windowsOf: async () => {
      if (over.windowsFail) throw new Error('home not connected');
      return over.windows ?? [];
    },
    move: async (req) => {
      calls.push(`move ${req.window.kind === 'agent' ? req.window.agentId : req.window.paneKey} -> ${req.targetProjectId}`);
      return over.refuse?.(req) ?? { ok: true, kind: req.window.kind, windowId: 'x', projectId: req.projectId, targetProjectId: req.targetProjectId, hostId: 'local', promoted: false, scopes: [] };
    },
    close: async (_p, w) => {
      calls.push(`close ${w.windowId}`);
      if (over.closeFails?.includes(w.windowId)) throw new Error('refused to stop');
    },
    recordHomeWindows: (_p, ws) => calls.push(`record ${ws.map((w) => w.windowId).join(',')}`),
    orphanRecords: () => orphans,
    forgetRecord: (record) => {
      const id = record.id;
      calls.push(`forget ${id}`);
      if (over.memoryFails?.includes(id)) return 'memory-failed';
      const i = orphans.findIndex((o) => o.id === id);
      if (i >= 0) orphans.splice(i, 1);
      return i >= 0 ? 'forgotten' : 'not-found';
    },
    acknowledged: () => ack,
    setAcknowledged: (ids) => {
      ack = ids;
    },
    projectsChanged: () => calls.push('changed'),
  };
  return { deps, calls, listed };
}

const W: ProjectWindow[] = [
  { kind: 'agent', windowId: 'agent-1', agentId: 'agent-1' },
  { kind: 'terminal', windowId: 'w-2', scopeId: 'p-a', paneKey: 'k-2' },
];

describe('projects:create', () => {
  it('creates a name-only project from one trimmed line; refuses empty, control characters or overlong', () => {
    const { deps, calls } = rig();
    expect(createNameOnlyProject(deps, { label: '  Notes ' })).toEqual({ ok: true, project: { id: 'p-new', label: 'Notes', sortOrder: 3 } });
    expect(calls).toEqual(['create Notes', 'changed']);
    for (const label of ['', '   ', 'a\nb', 'x'.repeat(201), 7]) {
      expect(createNameOnlyProject(deps, { label })).toMatchObject({ ok: false, reason: 'invalid' });
    }
  });
});

describe('projects:rename', () => {
  it('renames a listed or a name-only project to one trimmed line, and says the projects changed', () => {
    const { deps, calls } = rig();
    expect(renameProject(deps, { projectId: 'p-a', label: '  Web app ' })).toEqual({ ok: true, label: 'Web app' });
    expect(renameProject(deps, { projectId: 'p-n', label: 'Notes' })).toEqual({ ok: true, label: 'Notes' });
    expect(calls).toEqual(['rename p-a Web app', 'changed', 'rename p-n Notes', 'changed']);
  });

  it('refuses a bad name or no project, and an unknown project, changing nothing', () => {
    const { deps, calls } = rig();
    for (const label of ['', '   ', 'a\nb', 'tab\there', 'x'.repeat(201), 7, undefined]) {
      expect(renameProject(deps, { projectId: 'p-a', label })).toMatchObject({ ok: false, reason: 'invalid' });
    }
    expect(renameProject(deps, { label: 'x' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(renameProject(deps, { projectId: 'p-gone', label: 'x' })).toMatchObject({ ok: false, reason: 'unknown-project' });
    expect(calls).toEqual([]);
  });
});

describe('projects:delete', () => {
  it('needs an explicit disposition (there is no default)', async () => {
    const { deps, calls } = rig({ windows: W });
    for (const disposition of [undefined, {}, { kind: 'drop' }, { kind: 'move' }]) {
      expect(await deleteProject(deps, { projectId: 'p-a', disposition })).toMatchObject({ ok: false, reason: 'invalid' });
    }
    expect(calls).toEqual([]);
  });

  it('move: terminal windows first, then agents; the project goes only once every window moved', async () => {
    const { deps, calls } = rig({ windows: W });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-b' } })).toEqual({ ok: true, moved: 2, closed: 0, kept: 0 });
    expect(calls).toEqual(['move k-2 -> p-b', 'move agent-1 -> p-b', 'remove p-a', 'changed']);
  });

  it('move: a window that cannot move keeps the project, and is listed with its refusal', async () => {
    const { deps, calls, listed } = rig({
      windows: W,
      refuse: (req) => (req.window.kind === 'terminal' ? { ok: false, reason: 'first-tab', message: 'first tab' } : null),
    });
    const result = await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-b' } });
    expect(result).toMatchObject({ ok: false, reason: 'windows-remain', remaining: [{ windowId: 'w-2', reason: 'first-tab' }] });
    expect(calls).not.toContain('remove p-a');
    expect(listed.has('p-a')).toBe(true);
  });

  it('move: refuses itself, an unknown target and a project whose windows cannot all be read', async () => {
    const { deps } = rig({ windows: W });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-a' } })).toMatchObject({ reason: 'same-project' });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-x' } })).toMatchObject({ reason: 'unknown-target' });
    expect(await deleteProject(deps, { projectId: 'p-x', disposition: { kind: 'close' } })).toMatchObject({ reason: 'unknown-project' });
    const failing = rig({ windowsFail: true });
    expect(await deleteProject(failing.deps, { projectId: 'p-a', disposition: { kind: 'keep' } })).toMatchObject({ reason: 'host-not-connected' });
    expect(failing.calls).toEqual([]);
  });

  it('close: every window closes; one that refuses keeps the project', async () => {
    const ok = rig({ windows: W });
    expect(await deleteProject(ok.deps, { projectId: 'p-a', disposition: { kind: 'close' } })).toEqual({ ok: true, moved: 0, closed: 2, kept: 0 });
    expect(ok.calls).toEqual(['close agent-1', 'close w-2', 'remove p-a', 'changed']);
    const refused = rig({ windows: W, closeFails: ['agent-1'] });
    expect(await deleteProject(refused.deps, { projectId: 'p-a', disposition: { kind: 'close' } })).toMatchObject({
      ok: false,
      reason: 'windows-remain',
      remaining: [{ windowId: 'agent-1', reason: 'failed' }],
    });
    expect(refused.calls).not.toContain('remove p-a');
  });

  it('keep: records the home windows first, closes and moves nothing, then removes the project', async () => {
    const { deps, calls } = rig({ windows: W });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'keep' } })).toEqual({ ok: true, moved: 0, closed: 0, kept: 2 });
    expect(calls).toEqual(['record agent-1,w-2', 'remove p-a', 'changed']);
  });

  it('a name-only project has no window: it is removed whatever the disposition', async () => {
    const { deps, calls } = rig();
    expect(await deleteProject(deps, { projectId: 'p-n', disposition: { kind: 'close' } })).toEqual({ ok: true, moved: 0, closed: 0, kept: 0 });
    expect(calls).toEqual(['remove-name p-n', 'changed']);
  });

  it('a name-only project that a window record names is not deleted (the window would be lost)', async () => {
    const { deps, calls } = rig({ records: { 'p-n': 1 } });
    expect(await deleteProject(deps, { projectId: 'p-n', disposition: { kind: 'keep' } })).toMatchObject({ ok: false, reason: 'windows-remain', moved: 0 });
    expect(calls).toEqual([]);
  });

  it('move: a session\'s root window refused first-tab while a sibling remains moves once the siblings moved', async () => {
    // As the daemon does: the root window (w-root) of a session is refused while another window of it remains.
    const inSession = new Set(['k-root', 'k-2', 'k-3']);
    const windows: ProjectWindow[] = [
      { kind: 'terminal', windowId: 'w-root', scopeId: 'p-a', paneKey: 'k-root' },
      { kind: 'terminal', windowId: 'w-2', scopeId: 'p-a', paneKey: 'k-2' },
      { kind: 'terminal', windowId: 'w-3', scopeId: 'p-a', paneKey: 'k-3' },
      { kind: 'agent', windowId: 'agent-1', agentId: 'agent-1' },
    ];
    const { deps, calls } = rig({
      windows,
      refuse: (req) => {
        if (req.window.kind !== 'terminal') return null;
        if (req.window.paneKey === 'k-root' && inSession.size > 1) return { ok: false, reason: 'first-tab', message: 'first tab' };
        inSession.delete(req.window.paneKey);
        return null;
      },
    });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-b' } })).toEqual({ ok: true, moved: 4, closed: 0, kept: 0 });
    expect(calls).toEqual(['move k-root -> p-b', 'move k-2 -> p-b', 'move k-3 -> p-b', 'move k-root -> p-b', 'move agent-1 -> p-b', 'remove p-a', 'changed']);
  });

  it('move: a first-tab refusal that no other move clears stops after one more pass, and the reply counts what moved', async () => {
    const { deps, calls } = rig({
      windows: [
        { kind: 'terminal', windowId: 'w-root', scopeId: 'p-a', paneKey: 'k-root' },
        { kind: 'terminal', windowId: 'w-2', scopeId: 'p-a', paneKey: 'k-2' },
      ],
      refuse: (req) => (req.window.kind === 'terminal' && req.window.paneKey === 'k-root' ? { ok: false, reason: 'first-tab', message: 'first tab' } : null),
    });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-b' } })).toMatchObject({
      ok: false,
      reason: 'windows-remain',
      moved: 1,
      remaining: [{ windowId: 'w-root', reason: 'first-tab' }],
    });
    expect(calls.filter((c) => c === 'move k-root -> p-b')).toHaveLength(2);
  });

  it('move: an agent that moved as a split of a terminal window (unknown here now) is not left behind', async () => {
    const { deps, calls } = rig({
      windows: [{ kind: 'agent', windowId: 'agent-1', agentId: 'agent-1' }, { kind: 'terminal', windowId: 'w-2', scopeId: 'p-a', paneKey: 'k-2' }],
      refuse: (req) => (req.window.kind === 'agent' ? { ok: false, reason: 'unknown-window', message: 'gone' } : null),
    });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-b' } })).toEqual({ ok: true, moved: 1, closed: 0, kept: 0 });
    expect(calls).toEqual(['move k-2 -> p-b', 'move agent-1 -> p-b', 'remove p-a', 'changed']);
  });

  it('move: an agent refused for another reason keeps the project', async () => {
    const { deps } = rig({
      windows: [{ kind: 'agent', windowId: 'agent-1', agentId: 'agent-1' }],
      refuse: () => ({ ok: false, reason: 'other-host', message: 'other host' }),
    });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-b' } })).toMatchObject({
      ok: false,
      reason: 'windows-remain',
      moved: 0,
      remaining: [{ windowId: 'agent-1', reason: 'other-host' }],
    });
  });

  it('move: a name-only target is accepted (the first window locates it)', async () => {
    const { deps, calls } = rig({ windows: W });
    expect(await deleteProject(deps, { projectId: 'p-a', disposition: { kind: 'move', targetProjectId: 'p-n' } })).toMatchObject({ ok: true, moved: 2 });
    expect(calls).toContain('move k-2 -> p-n');
  });

  it('merge is delete with move into the other project', async () => {
    const { deps, calls } = rig({ windows: W });
    expect(await mergeProjects(deps, { from: 'p-a', into: 'p-b' })).toMatchObject({ ok: true, moved: 2 });
    expect(calls).toContain('remove p-a');
  });
});

describe('orphans', () => {
  it('are listed with their former project; the notice shows until each is acknowledged', () => {
    const { deps } = rig();
    expect(listOrphans(deps)).toMatchObject({ notice: true, windows: [{ id: 'agent-o1', formerProjectId: 'p-gone', harness: 'claude' }, { id: 'agent-o2' }] });
    acknowledgeOrphans(deps, { ids: ['agent-o1', 'not-an-orphan'] });
    expect(listOrphans(deps).notice).toBe(true);
    acknowledgeOrphans(deps, { ids: ['agent-o2'] });
    expect(listOrphans(deps).notice).toBe(false);
    expect([...deps.acknowledged()].sort()).toEqual(['agent-o1', 'agent-o2']);
  });

  it('acknowledge refuses input that is not a list of ids, typed, storing nothing', () => {
    const { deps } = rig();
    for (const raw of [null, {}, { ids: 'agent-o1' }, { ids: Array.from({ length: 10_001 }, () => 'x') }]) {
      expect(acknowledgeOrphans(deps, raw)).toEqual({ ok: false, reason: 'invalid' });
    }
    expect([...deps.acknowledged()]).toEqual([]);
    expect(acknowledgeOrphans(deps, { ids: ['agent-o1'] })).toEqual({ ok: true });
  });

  it('forget removes only an orphan record', () => {
    const { deps, calls } = rig();
    expect(forgetOrphan(deps, { windowId: 'agent-o1' })).toEqual({ ok: true });
    expect(forgetOrphan(deps, { windowId: 'agent-live' })).toEqual({ ok: false, reason: 'not-found' });
    expect(calls).toEqual(['forget agent-o1']);
  });

  it('forget reports a tab memory that could not be changed as its own reason', () => {
    const { deps } = rig({ memoryFails: ['agent-o1'] });
    expect(forgetOrphan(deps, { windowId: 'agent-o1' })).toEqual({ ok: false, reason: 'memory-failed' });
  });
});

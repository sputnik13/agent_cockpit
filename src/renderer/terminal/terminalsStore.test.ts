import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  list: vi.fn<(projectId?: string) => Promise<string[]>>(),
  close: vi.fn<(key: string, kill?: boolean, projectId?: string) => Promise<void>>(),
}));
let activeProjectId: string | null = 'project-a';

vi.mock('../providerClient', () => ({
  agentCockpit: {
    terminal: {
      list: bridge.list,
      close: bridge.close,
    },
  },
  useProjectsStore: {
    getState: () => ({ activeId: activeProjectId }),
  },
}));

import { terminalsSliceOf, useTerminalsStore } from './terminalsStore';
import { pendingTerminalDirectory, pendingTerminalHarness } from './terminalRegistry';
import { tabKeyId, useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';

const slice = (projectId: string) => terminalsSliceOf(useTerminalsStore.getState(), projectId);
const seed = (projectId: string, keys: string[], activeKey: string | null) =>
  useTerminalsStore.setState((s) => ({
    byProject: { ...s.byProject, [projectId]: { keys, activeKey, loaded: true } },
  }));

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  activeProjectId = 'project-a';
  bridge.list.mockReset();
  bridge.close.mockReset().mockResolvedValue(undefined);
  useTerminalsStore.setState({ projectId: 'project-a', byProject: {} });
});

describe('useTerminalsStore project boundaries', () => {
  it('ignores a stale project list after the active project changes', async () => {
    const a = deferred<string[]>();
    const b = deferred<string[]>();
    bridge.list.mockImplementation((projectId) =>
      projectId === 'project-a' ? a.promise : b.promise,
    );

    const pendingA = useTerminalsStore.getState().init();
    activeProjectId = 'project-b';
    const pendingB = useTerminalsStore.getState().init();
    b.resolve(['b1']);
    await pendingB;
    a.resolve(['a1']);
    await pendingA;

    expect(slice('project-b')).toMatchObject({ keys: ['b1'], activeKey: 'b1' });
    // The late A response is dropped: A keeps no list from a stale activation.
    expect(slice('project-a')).toMatchObject({ keys: [], loaded: false });
  });

  it('does not synthesize a retired t1 when mux topology has no panes', async () => {
    bridge.list.mockResolvedValue([]);

    await useTerminalsStore.getState().init(false);

    expect(slice('project-a')).toMatchObject({ keys: [], activeKey: null, loaded: true });
  });

  it('clears another project’s keys when the newly active project has no terminal inventory', async () => {
    seed('project-a', ['a1'], 'a1');
    activeProjectId = 'project-b';
    bridge.list.mockResolvedValue([]);

    await useTerminalsStore.getState().init(false);

    expect(useTerminalsStore.getState().projectId).toBe('project-b');
    expect(slice('project-b')).toMatchObject({ keys: [], activeKey: null });
    expect(slice('project-a')).toMatchObject({ keys: ['a1'], activeKey: 'a1' });
  });

  it('does not remove a current-project same-key tab when an older close completes', async () => {
    const closeA = deferred<void>();
    bridge.close.mockReturnValue(closeA.promise);
    seed('project-a', ['same-key'], 'same-key');

    const pendingClose = useTerminalsStore.getState().close('same-key');
    activeProjectId = 'project-b';
    seed('project-b', ['same-key'], 'same-key');
    closeA.resolve();
    await pendingClose;

    expect(slice('project-b')).toMatchObject({
      keys: ['same-key'],
      activeKey: 'same-key',
    });
    // The completion edits only the captured project's own slice.
    expect(slice('project-a').keys).toEqual([]);
    expect(bridge.close).toHaveBeenCalledWith('same-key', true, 'project-a');
  });

  it('retains the tab when daemon destruction is rejected', async () => {
    bridge.close.mockRejectedValue(new Error('daemon rejected close'));
    seed('project-a', ['live'], 'live');

    await expect(useTerminalsStore.getState().close('live')).rejects.toThrow('daemon rejected close');

    expect(slice('project-a')).toMatchObject({ keys: ['live'], activeKey: 'live' });
  });
});

describe('useTerminalsStore review fixes', () => {
  it('a failed list is a fallback, never authoritative', async () => {
    bridge.list.mockRejectedValue(new Error('boom'));
    await useTerminalsStore.getState().init(true);
    expect(slice('project-a')).toMatchObject({ keys: ['t1'], loaded: false });
  });

  it('keeps the current activeKey when it is still in the inventory', async () => {
    seed('project-a', ['t1', 't2'], 't2');
    useTerminalsStore.setState({ projectId: null });
    bridge.list.mockResolvedValue(['t1', 't2']);
    await useTerminalsStore.getState().init(false);
    expect(slice('project-a').activeKey).toBe('t2');
  });

  it('a cold start restores the saved terminal active tab; a live selection or a missing key wins over it', async () => {
    const saved = (k: string) => tabKeyId({ kind: 'terminal', backend: 'session', epoch: '', id: k });
    useWorkspaceTabsStore.setState({ byProject: { 'project-a': { order: [], active: saved('t2') } } });
    bridge.list.mockResolvedValue(['t1', 't2']);
    await useTerminalsStore.getState().init(false);
    expect(slice('project-a').activeKey).toBe('t2');
    // This activation already has a selection: the saved tab does not override it.
    seed('project-a', ['t1', 't2'], 't1');
    useTerminalsStore.setState({ projectId: null });
    await useTerminalsStore.getState().init(false);
    expect(slice('project-a').activeKey).toBe('t1');
    // The saved tab is gone from the inventory: first key.
    useTerminalsStore.setState({ projectId: null, byProject: {} });
    bridge.list.mockResolvedValue(['t1', 't3']);
    await useTerminalsStore.getState().init(false);
    expect(slice('project-a').activeKey).toBe('t1');
    useWorkspaceTabsStore.setState({ byProject: {} });
  });

  it('removing a session tab clears its label and saved order so a reused key starts fresh', () => {
    seed('project-a', ['t1', 't2'], 't1');
    const id = tabKeyId({ kind: 'terminal', backend: 'session', epoch: '', id: 't2' });
    useTerminalTabLabelsStore.getState().rename('project-a', id, 'logs');
    useWorkspaceTabsStore.getState().setOrder('project-a', ['x', id]);
    useTerminalsStore.getState().remove('t2', 'project-a');
    expect(tabLabelsOf(useTerminalTabLabelsStore.getState(), 'project-a')[id]).toBeUndefined();
    expect(useWorkspaceTabsStore.getState().byProject['project-a']?.order).toEqual(['x']);
  });
});

describe('tabLabelsOf', () => {
  it('returns a stable reference across reads', () => {
    const st = useTerminalTabLabelsStore.getState();
    expect(tabLabelsOf(st, 'project-zz')).toBe(tabLabelsOf(st, 'project-zz'));
  });
});

describe('useTerminalsStore per-project slices', () => {
  it('keeps an empty inventory from erasing a pending create in the same activation only', async () => {
    bridge.list.mockResolvedValue([]);
    useTerminalsStore.getState().add('t9');
    await useTerminalsStore.getState().init(false);
    expect(slice('project-a').keys).toEqual(['t9']);

    // A later visit (another project committed in between) replaces the cached list.
    activeProjectId = 'project-b';
    bridge.list.mockResolvedValue(['b1']);
    await useTerminalsStore.getState().init(false);
    activeProjectId = 'project-a';
    bridge.list.mockResolvedValue([]);
    await useTerminalsStore.getState().init(false);
    expect(slice('project-a')).toMatchObject({ keys: [], activeKey: null, loaded: true });
  });

  it('add/setActive/remove address only their own project', () => {
    const key = useTerminalsStore.getState().add();
    seed('project-b', ['b1', 'b2'], 'b1');
    useTerminalsStore.getState().setActive('b2', 'project-b');
    useTerminalsStore.getState().remove(key, 'project-b');
    expect(slice('project-a')).toMatchObject({ keys: [key], activeKey: key });
    expect(slice('project-b')).toMatchObject({ keys: ['b1', 'b2'], activeKey: 'b2' });
    useTerminalsStore.getState().remove('b2', 'project-b');
    expect(slice('project-b')).toMatchObject({ keys: ['b1'], activeKey: 'b1' });
    expect(slice('project-a')).toMatchObject({ keys: [key], activeKey: key });
  });

  it('a disconnect keeps the keys but drops authority; eviction drops the slice', async () => {
    bridge.list.mockResolvedValue(['a1', 'a2']);
    await useTerminalsStore.getState().init();
    expect(slice('project-a')).toMatchObject({ keys: ['a1', 'a2'], loaded: true });

    useTerminalsStore.getState().clearForDisconnect('project-a');
    expect(slice('project-a')).toMatchObject({ keys: ['a1', 'a2'], loaded: false });

    useTerminalsStore.getState().evict('project-a');
    expect(useTerminalsStore.getState().byProject['project-a']).toBeUndefined();
    expect(useTerminalsStore.getState().projectId).toBeNull();
  });

  it('resetAll clears every project', () => {
    seed('project-a', ['a1'], 'a1');
    seed('project-b', ['b1'], 'b1');
    useTerminalsStore.getState().resetAll();
    expect(useTerminalsStore.getState().byProject).toEqual({});
  });
});

describe('a directory chosen for a terminal that never opened (pendingDirectories)', () => {
  it('is dropped when the tab is removed, so a reused key cannot inherit it', () => {
    const key = useTerminalsStore.getState().add(undefined, '/w/old');
    expect(pendingTerminalDirectory('project-a', key)).toBe('/w/old');
    useTerminalsStore.getState().remove(key);
    expect(pendingTerminalDirectory('project-a', key)).toBeUndefined();
  });

  it('is replaced by a plain create under the same key (no stale inheritance)', () => {
    const key = useTerminalsStore.getState().add('t7', '/w/stale');
    useTerminalsStore.setState((s) => ({
      byProject: { ...s.byProject, 'project-a': { keys: [], activeKey: null, loaded: true } },
    }));
    expect(useTerminalsStore.getState().add(key)).toBe(key);
    expect(pendingTerminalDirectory('project-a', key)).toBeUndefined();
  });
});

describe('a harness chosen for a terminal that never opened (pendingHarnesses)', () => {
  const spec = { harness: 'claude' as const, cwd: '/w', resume: 'sess-1' };

  it('is held for the key until the first open, and a plain create under a reused key clears it', () => {
    const key = useTerminalsStore.getState().add('t5', '/w', spec);
    expect(pendingTerminalHarness('project-a', key)).toEqual(spec);
    useTerminalsStore.setState((s) => ({
      byProject: { ...s.byProject, 'project-a': { keys: [], activeKey: null, loaded: true } },
    }));
    expect(useTerminalsStore.getState().add(key)).toBe(key);
    expect(pendingTerminalHarness('project-a', key)).toBeUndefined();
  });
});

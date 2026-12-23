// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorktreeRecord } from '@shared/ipc/channels';

const mockListWorktrees = vi.fn<() => Promise<WorktreeRecord[]>>();

vi.stubGlobal('window', {
  api: { provider: { listWorktrees: mockListWorktrees }, events: { onWatch: vi.fn(() => () => {}) } },
});

let _activeId: string | null = 'project-a';

vi.mock('@renderer/providerClient', () => ({
  agentCockpit: {
    provider: { listWorktrees: (...args: unknown[]) => mockListWorktrees(...args) },
    location: { listWorktrees: (...args: unknown[]) => mockLocationListWorktrees(...args) },
    events: { onWatch: vi.fn(() => () => {}) },
  },
  useProjectsStore: Object.assign(
    (selector: (s: { activeId: string | null }) => unknown) => selector({ activeId: _activeId }),
    { getState: () => ({ activeId: _activeId }) },
  ),
}));

import { unlistedSelectionOf, useWorktreeStore } from './worktreeStore';
import { keyAt, localProject, seedProjects } from '@renderer/testing/locationFixtures';

const mockLocationListWorktrees = vi.fn<() => Promise<WorktreeRecord[]>>();
const KA = keyAt('/repo-a');
const KB = keyAt('/repo-b');
/** A location that is no project's home: project-c's panels are pinned to it. */
const KX = keyAt('/elsewhere/agent');

function wt(path: string, over: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return { path, branch: 'main', head: 'abc', locked: false, prunable: false, detached: false, ...over };
}

const WT_A = [wt('/repo-a')];

function resetStore(): void {
  useWorktreeStore.setState({ byLocation: {} });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
  _activeId = 'project-a';
  seedProjects([localProject('project-a', '/repo-a'), localProject('project-b', '/repo-b'), localProject('project-c', '/repo-c', { mode: 'pinned', hostId: 'local', root: '/elsewhere/agent' })], 'project-a');
});

describe('worktreeStore.loadWorktrees selection resolution (T2)', () => {
  it('defaults the active worktree to the first when none is selected', async () => {
    mockListWorktrees.mockResolvedValue([wt('/repo/A'), wt('/repo/B')]);

    await useWorktreeStore.getState().loadWorktrees(KA);

    const slice = useWorktreeStore.getState().byLocation[KA]!;
    expect(slice.worktrees).toHaveLength(2);
    expect(slice.activeWorktree).toBe('/repo/A');
    expect(slice.loading).toBe(false);
    // A project's home is read through the project, as before step 4.
    expect(mockListWorktrees).toHaveBeenCalledWith('project-a');
  });

  it('keeps a still-valid selection across a reload', async () => {
    mockListWorktrees.mockResolvedValue([wt('/repo/A'), wt('/repo/B')]);
    await useWorktreeStore.getState().loadWorktrees(KA);
    useWorktreeStore.getState().setWorktree(KA, '/repo/B');

    await useWorktreeStore.getState().loadWorktrees(KA);

    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBe('/repo/B');
  });

  it('falls back to the new first worktree when the selection disappears', async () => {
    mockListWorktrees
      .mockResolvedValueOnce([wt('/repo/A')])
      .mockResolvedValueOnce([wt('/repo/B')]); // A no longer present
    await useWorktreeStore.getState().loadWorktrees(KA);
    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBe('/repo/A');

    await useWorktreeStore.getState().loadWorktrees(KA);
    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBe('/repo/B');
  });

  it('resolves to null when there are no worktrees', async () => {
    mockListWorktrees.mockResolvedValue([]);
    await useWorktreeStore.getState().loadWorktrees(KA);
    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBeNull();
  });

  it('isolates slices per location (no cross-location bleed)', async () => {
    mockListWorktrees.mockResolvedValueOnce([wt('/repo-a')]).mockResolvedValueOnce([wt('/repo-b')]);
    await useWorktreeStore.getState().loadWorktrees(KA);
    await useWorktreeStore.getState().loadWorktrees(KB);

    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBe('/repo-a');
    expect(useWorktreeStore.getState().byLocation[KB]!.activeWorktree).toBe('/repo-b');
  });

  it('drops a stale resolution when the slice was evicted mid-load', async () => {
    let resolveWT!: (v: WorktreeRecord[]) => void;
    mockListWorktrees.mockReturnValue(new Promise<WorktreeRecord[]>((r) => { resolveWT = r; }));

    const loadPromise = useWorktreeStore.getState().loadWorktrees(KA);
    useWorktreeStore.getState().evict(KA);
    resolveWT(WT_A);
    await loadPromise;

    expect(useWorktreeStore.getState().byLocation[KA]).toBeUndefined();
  });

  it('clears to empty (not stale data) on a load error', async () => {
    useWorktreeStore.setState({
      byLocation: { [KA]: { worktrees: WT_A, activeWorktree: '/repo-a', loading: false } },
    });
    mockListWorktrees.mockRejectedValue(new Error('SSH disconnected'));

    await useWorktreeStore.getState().loadWorktrees(KA);

    const slice = useWorktreeStore.getState().byLocation[KA]!;
    expect(slice.worktrees).toEqual([]);
    expect(slice.activeWorktree).toBeNull();
    expect(slice.loading).toBe(false);
  });
});

describe('worktreeStore setWorktree / clearForDisconnect / evict', () => {
  function seed(): void {
    useWorktreeStore.setState({
      byLocation: { [KA]: { worktrees: WT_A, activeWorktree: '/repo-a', loading: false } },
    });
  }

  it('setWorktree updates only the active worktree', () => {
    useWorktreeStore.setState({
      byLocation: { [KA]: { worktrees: [wt('/repo/A'), wt('/repo/B')], activeWorktree: '/repo/A', loading: false } },
    });
    useWorktreeStore.getState().setWorktree(KA, '/repo/B');
    const slice = useWorktreeStore.getState().byLocation[KA]!;
    expect(slice.activeWorktree).toBe('/repo/B');
    expect(slice.worktrees).toHaveLength(2);
  });

  it('clearForDisconnect resets the slice to empty but keeps the key', () => {
    seed();
    useWorktreeStore.getState().clearForDisconnect(KA);
    const slice = useWorktreeStore.getState().byLocation[KA]!;
    expect(slice.worktrees).toEqual([]);
    expect(slice.activeWorktree).toBeNull();
    expect(slice.loading).toBe(false);
  });

  it('evict deletes the slice key entirely', () => {
    seed();
    useWorktreeStore.getState().evict(KA);
    expect(useWorktreeStore.getState().byLocation[KA]).toBeUndefined();
  });
});

describe('worktreeStore away from a home (a location the panels follow or are pinned to)', () => {
  it('reads the location by host and directory, and selects its own directory by default', async () => {
    mockLocationListWorktrees.mockResolvedValue([wt('/repo/A'), wt('/repo/B')]);
    await useWorktreeStore.getState().loadWorktrees(KX);

    expect(mockLocationListWorktrees).toHaveBeenCalledWith({ hostId: 'local', root: '/elsewhere/agent' });
    expect(mockListWorktrees).not.toHaveBeenCalled();
    const slice = useWorktreeStore.getState().byLocation[KX]!;
    expect(slice.activeWorktree).toBe('/elsewhere/agent');
    expect(unlistedSelectionOf(slice)).toBe('/elsewhere/agent');
  });

  it('keeps its own directory across a reload, and a listed worktree once one is picked', async () => {
    mockLocationListWorktrees.mockResolvedValue([wt('/repo/A')]);
    await useWorktreeStore.getState().loadWorktrees(KX);
    await useWorktreeStore.getState().loadWorktrees(KX);
    expect(useWorktreeStore.getState().byLocation[KX]!.activeWorktree).toBe('/elsewhere/agent');

    useWorktreeStore.getState().setWorktree(KX, '/repo/A');
    await useWorktreeStore.getState().loadWorktrees(KX);
    const slice = useWorktreeStore.getState().byLocation[KX]!;
    expect(slice.activeWorktree).toBe('/repo/A');
    expect(unlistedSelectionOf(slice)).toBeNull();
  });

  it('keeps its own directory selected when the list cannot be read (a folder that is not a repository)', async () => {
    mockLocationListWorktrees.mockRejectedValue(new Error('not a git repository'));
    await useWorktreeStore.getState().loadWorktrees(KX);
    expect(useWorktreeStore.getState().byLocation[KX]).toMatchObject({ worktrees: [], activeWorktree: '/elsewhere/agent' });
  });

  it('reads nothing for a key no listed project shows or is at', async () => {
    await useWorktreeStore.getState().loadWorktrees(keyAt('/nobody'));
    expect(mockListWorktrees).not.toHaveBeenCalled();
    expect(mockLocationListWorktrees).not.toHaveBeenCalled();
    expect(useWorktreeStore.getState().byLocation[keyAt('/nobody')]).toBeUndefined();
  });
});

describe('a home no connected project is at, shown by a connected project that follows a window there', () => {
  it('is read by location, never through the home project, whose session main no longer has', async () => {
    const { useSessionStore } = await import('@renderer/providerClient/sessionStore');
    const { useAgentWindowsStore } = await import('@renderer/agent/agentWindowsStore');
    const { useWorkspaceTabsStore } = await import('@renderer/workspace/workspaceTabsStore');
    // Main's `providerFor`: a project with no live session is refused `SessionGoneError`.
    mockListWorktrees.mockImplementation(async (...args: unknown[]) => {
      const id = args[0] as string;
      if (useSessionStore.getState().statuses[id]?.state !== 'connected') {
        throw new Error(`Error invoking remote method 'provider:list-worktrees': Error: session gone: ${id}`);
      }
      return [wt('/repo-b')];
    });
    mockLocationListWorktrees.mockResolvedValue([wt('/repo-b'), wt('/repo-b/.wt/x')]);
    seedProjects([localProject('project-a', '/repo-a', { mode: 'follow' }), localProject('project-b', '/repo-b')], 'project-a');
    useAgentWindowsStore.getState().set('project-a', new Set(['w']), { w: { hostId: 'local', root: '/repo-b' } });
    useWorkspaceTabsStore.getState().setActive('project-a', 'agent:w');
    useSessionStore.setState({ statuses: { 'project-a': { state: 'connected', since: 'x' } } } as never);

    await useWorktreeStore.getState().loadWorktrees(KB);

    expect(mockLocationListWorktrees).toHaveBeenCalledWith({ hostId: 'local', root: '/repo-b' });
    expect(mockListWorktrees).not.toHaveBeenCalledWith('project-b');
    expect(useWorktreeStore.getState().byLocation[KB]).toMatchObject({ worktrees: [wt('/repo-b'), wt('/repo-b/.wt/x')], activeWorktree: '/repo-b' });
    useSessionStore.setState({ statuses: {} } as never);
    useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  });
});

describe('selectionBase', () => {
  it('is null for no selection and for the primary worktree (the project root), the path otherwise', async () => {
    const { selectionBase } = await import('./worktreeStore');
    expect(selectionBase(KA)).toBeNull();
    mockListWorktrees.mockResolvedValue([wt('/repo-a'), wt('/repo/B')]);
    await useWorktreeStore.getState().loadWorktrees(KA);
    expect(selectionBase(KA)).toBeNull();
    useWorktreeStore.getState().setWorktree(KA, '/repo/B');
    expect(selectionBase(KA)).toBe('/repo/B');
    useWorktreeStore.getState().setWorktree(KA, '/elsewhere/agent');
    expect(selectionBase(KA)).toBe('/elsewhere/agent');
  });
});

describe('selectionBase away from a home that is a linked worktree (git lists the MAIN worktree first)', () => {
  it('the main worktree selected is a base; the location\'s own root is not', async () => {
    const { selectionBase } = await import('./worktreeStore');
    const feature = keyAt('/work/repo-feature');
    seedProjects(
      [localProject('project-a', '/repo-a', { mode: 'pinned', hostId: 'local', root: '/work/repo-feature' })],
      'project-a',
    );
    mockLocationListWorktrees.mockResolvedValue([wt('/work/repo'), wt('/work/repo-feature')]);
    await useWorktreeStore.getState().loadWorktrees(feature);
    expect(useWorktreeStore.getState().byLocation[feature]!.activeWorktree).toBe('/work/repo-feature');
    expect(selectionBase(feature)).toBeNull();
    // Changes and Explorer now show /work/repo: the Workgraph reads and writes there too, never the location root.
    useWorktreeStore.getState().setWorktree(feature, '/work/repo');
    expect(selectionBase(feature)).toBe('/work/repo');
  });

  it('at a home whose root is a linked worktree, the default (the main worktree, listed first) is NOT a base', async () => {
    const { selectionBase } = await import('./worktreeStore');
    mockListWorktrees.mockResolvedValue([wt('/work/main'), wt('/repo-a'), wt('/work/other')]);
    await useWorktreeStore.getState().loadWorktrees(KA);
    // Default selection at a home is worktrees[0] (Changes and Explorer show it, as before step 4); beads stay at
    // the project root, as before step 4.
    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBe('/work/main');
    expect(selectionBase(KA)).toBeNull();
    // Chosen again, the default is still no base; the root chosen is none either; another worktree chosen is one.
    useWorktreeStore.getState().setWorktree(KA, '/work/main');
    expect(selectionBase(KA)).toBeNull();
    useWorktreeStore.getState().setWorktree(KA, '/repo-a/');
    expect(selectionBase(KA)).toBeNull();
    useWorktreeStore.getState().setWorktree(KA, '/work/other');
    expect(selectionBase(KA)).toBe('/work/other');
    // A reload that keeps the selection keeps it chosen; one that drops it falls back to the default (no base).
    await useWorktreeStore.getState().loadWorktrees(KA);
    expect(selectionBase(KA)).toBe('/work/other');
    mockListWorktrees.mockResolvedValue([wt('/work/main'), wt('/repo-a')]);
    await useWorktreeStore.getState().loadWorktrees(KA);
    expect(useWorktreeStore.getState().byLocation[KA]!.activeWorktree).toBe('/work/main');
    expect(selectionBase(KA)).toBeNull();
  });
});

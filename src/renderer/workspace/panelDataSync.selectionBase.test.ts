// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchCategory } from '@shared/watch/policy';
import type { WorktreeRecord } from '@shared/ipc/channels';

/**
 * Where the Workgraph reads and `br` writes go at a project's HOME, through the REAL projects, session, navigation,
 * worktree, beads and changes stores (only the bridge is faked): the default selection at a home is no base (the
 * project root, as before step 4) even when git spells the root differently (a symlink component, a case
 * difference) or the home is a LINKED worktree (git lists the main worktree first). Only a worktree the user chose
 * that is not the default is a base. An untagged `.beads` event (the home's primary watch) reloads the Workgraph
 * while it reads at the root.
 */

type Listener = (event: { projectId: string; worktreePath?: string; categories: WatchCategory[]; paths: string[]; at?: string }) => void;

const h = vi.hoisted(() => ({
  watchListener: { current: null as Listener | null },
  listWorktrees: vi.fn(),
  detectBeads: vi.fn(),
  getTaskGraph: vi.fn(),
  beadsClose: vi.fn(),
  setActiveWorktree: vi.fn(),
  setActiveWorktreeAt: vi.fn(),
  location: {
    listWorktrees: vi.fn(),
    getChangeset: vi.fn(),
    resolveBranchPoint: vi.fn(),
    detectBeads: vi.fn(),
    getTaskGraph: vi.fn(),
  },
}));

vi.mock('@renderer/providerClient', async () => {
  const projects = await vi.importActual<typeof import('@renderer/providerClient/projectsStore')>(
    '@renderer/providerClient/projectsStore',
  );
  const sessions = await vi.importActual<typeof import('@renderer/providerClient/sessionStore')>(
    '@renderer/providerClient/sessionStore',
  );
  return {
    agentCockpit: {
      watch: {
        setActiveWorktree: h.setActiveWorktree,
        setActiveWorktreeAt: h.setActiveWorktreeAt,
        holdPanelLocation: vi.fn().mockResolvedValue(undefined),
      },
      agent: { list: vi.fn().mockResolvedValue([]), statusWatch: vi.fn().mockResolvedValue([]), reconcilePanes: vi.fn().mockResolvedValue(null) },
      events: { onAgentPanes: vi.fn(() => () => {}) },
      provider: {
        listWorktrees: h.listWorktrees,
        getChangeset: vi.fn().mockResolvedValue({ worktree: '', baseline: 'HEAD', baselineKind: 'HEAD', files: [], generatedAt: '' }),
        resolveBranchPoint: vi.fn().mockResolvedValue(null),
        detectBeads: h.detectBeads,
        getTaskGraph: h.getTaskGraph,
        beadsClose: h.beadsClose,
      },
      location: h.location,
    },
    useSessionStore: sessions.useSessionStore,
    usePresenceStore: sessions.useSessionStore,
    useProjectsStore: projects.useProjectsStore,
    logDiagnostic: vi.fn(),
    projectLogScope: () => 'project',
  };
});
vi.mock('@renderer/watch/hub', () => ({
  subscribeWatch: vi.fn((sub: { onEvent: Listener }) => {
    h.watchListener.current = sub.onEvent;
    return () => {};
  }),
}));
vi.mock('@renderer/terminal/terminalRegistry', () => ({ disposeProject: vi.fn() }));

import { initPanelDataSync } from './panelDataSync';
import { selectionBase, useWorktreeStore } from '@renderer/worktree/worktreeStore';
import { useBeadsStore } from '@renderer/beads/beadsStore';
import { useChangesStore } from '@renderer/changes/changesStore';
import { useSessionStore } from '@renderer/providerClient/sessionStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { keyAt, localProject, seedProjects } from '@renderer/testing/locationFixtures';

const wt = (path: string): WorktreeRecord => ({ path, branch: 'main', head: 'abc', locked: false, prunable: false, detached: false });
const GRAPH = { issues: [], deps: [] };

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
const fireBeads = (worktreePath?: string): void =>
  h.watchListener.current!({
    projectId: 'p',
    categories: ['beads'],
    paths: ['.beads/issues.jsonl'],
    at: String(Math.random()),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
  });
/** The bases every Workgraph read so far was made with (`undefined` = the project root). */
const beadsBases = (): unknown[] => h.detectBeads.mock.calls.map((c) => c[1]);

let dispose: (() => void) | null = null;

async function connectAt(root: string, worktrees: WorktreeRecord[]): Promise<string> {
  h.listWorktrees.mockResolvedValue(worktrees);
  seedProjects([localProject('p', root)], 'p');
  useSessionStore.setState({ statuses: { p: { state: 'connected', since: '' } } } as never);
  dispose = initPanelDataSync();
  await flush();
  return keyAt(root);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.detectBeads.mockResolvedValue(true);
  h.getTaskGraph.mockResolvedValue(GRAPH);
  h.beadsClose.mockResolvedValue(undefined);
  h.setActiveWorktree.mockResolvedValue(undefined);
  h.setActiveWorktreeAt.mockResolvedValue(undefined);
  h.location.getChangeset.mockResolvedValue({ worktree: '', baseline: 'HEAD', baselineKind: 'HEAD', files: [], generatedAt: '' });
  h.location.resolveBranchPoint.mockResolvedValue(null);
  h.location.detectBeads.mockResolvedValue(false);
  h.location.getTaskGraph.mockResolvedValue(GRAPH);
  useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  useWorktreeStore.setState({ byLocation: {} });
  useBeadsStore.setState({ byLocation: {} });
  useChangesStore.setState({ byLocation: {} });
  useSessionStore.setState({ statuses: {} } as never);
});
afterEach(() => {
  dispose?.();
  dispose = null;
});

describe('a home whose root git spells differently (symlink component, case)', () => {
  it('the default selection is no base, and an untagged .beads event reloads the Workgraph', async () => {
    const K = await connectAt('/Users/me/link/repo', [wt('/private/real/repo'), wt('/private/real/repo-b')]);
    expect(useWorktreeStore.getState().byLocation[K]!.activeWorktree).toBe('/private/real/repo');
    expect(selectionBase(K)).toBeNull();
    expect(beadsBases().every((b) => b === undefined)).toBe(true);
    h.detectBeads.mockClear();
    fireBeads();
    await flush();
    expect(h.detectBeads).toHaveBeenCalledWith('p', undefined);
  });

  it('choosing the default worktree again keeps no base; choosing another worktree is a base', async () => {
    const K = await connectAt('/Users/me/Repo', [wt('/Users/me/repo'), wt('/Users/me/repo-b')]);
    useWorktreeStore.getState().setWorktree(K, '/Users/me/repo');
    expect(selectionBase(K)).toBeNull();
    useWorktreeStore.getState().setWorktree(K, '/Users/me/repo-b');
    expect(selectionBase(K)).toBe('/Users/me/repo-b');
    await flush();
    expect(h.detectBeads).toHaveBeenLastCalledWith('p', '/Users/me/repo-b');
  });
});

describe('a home that is a LINKED worktree (git lists the main worktree first)', () => {
  it('Workgraph reads and br writes stay at the project root, and its untagged .beads events reload', async () => {
    const K = await connectAt('/work/repo-wt', [wt('/work/repo'), wt('/work/repo-wt')]);
    // The default selection (what Changes and Explorer show) is git's first worktree, as on main.
    expect(useWorktreeStore.getState().byLocation[K]!.activeWorktree).toBe('/work/repo');
    expect(selectionBase(K)).toBeNull();
    expect(beadsBases().every((b) => b === undefined)).toBe(true);
    await useBeadsStore.getState().beadsClose(K, 'x-1', 'done');
    expect(h.beadsClose).toHaveBeenCalledWith('x-1', 'done', 'p', undefined);
    h.detectBeads.mockClear();
    fireBeads();
    await flush();
    expect(h.detectBeads).toHaveBeenCalledWith('p', undefined);
  });

  it('the project root chosen is no base; another worktree chosen is', async () => {
    const K = await connectAt('/work/repo-wt', [wt('/work/repo'), wt('/work/repo-wt'), wt('/work/repo-x')]);
    useWorktreeStore.getState().setWorktree(K, '/work/repo-wt');
    expect(selectionBase(K)).toBeNull();
    useWorktreeStore.getState().setWorktree(K, '/work/repo-x');
    expect(selectionBase(K)).toBe('/work/repo-x');
    await flush();
    expect(h.detectBeads).toHaveBeenLastCalledWith('p', '/work/repo-x');
    // A reload keeps the user's choice.
    fireBeads('/work/repo-x');
    await flush();
    expect(selectionBase(K)).toBe('/work/repo-x');
  });
});

describe('a home no connected project is at, shown by a connected project (following a window there)', () => {
  it('is read and told its selection by location, never through the home project, which main has no session for', async () => {
    // Main's `providerFor`: a project with no live session is refused `SessionGoneError`.
    h.listWorktrees.mockImplementation(async (projectId: string) => {
      if (useSessionStore.getState().statuses[projectId]?.state !== 'connected') {
        throw new Error(`Error invoking remote method 'provider:list-worktrees': Error: session gone: ${projectId}`);
      }
      return [wt(projectId === 'A' ? '/a' : '/b')];
    });
    h.detectBeads.mockImplementation(async (projectId: string) => {
      if (useSessionStore.getState().statuses[projectId]?.state !== 'connected') throw new Error(`session gone: ${projectId}`);
      return false;
    });
    h.location.listWorktrees.mockResolvedValue([wt('/b'), wt('/b/.wt/x')]);
    seedProjects([localProject('A', '/a', { mode: 'follow' }), localProject('B', '/b')], 'A');
    useAgentWindowsStore.getState().set('A', new Set(['w']), { w: { hostId: 'local', root: '/b' } });
    useWorkspaceTabsStore.getState().setActive('A', 'agent:w');
    useSessionStore.setState({ statuses: { A: { state: 'connected', since: '' } } } as never);
    dispose = initPanelDataSync();
    await flush();
    const KB = keyAt('/b');
    expect(h.location.listWorktrees).toHaveBeenCalledWith({ hostId: 'local', root: '/b' });
    expect(h.location.detectBeads).toHaveBeenCalledWith({ hostId: 'local', root: '/b' }, undefined);
    expect(h.listWorktrees).not.toHaveBeenCalledWith('B');
    expect(h.detectBeads).not.toHaveBeenCalledWith('B', undefined);
    expect(useWorktreeStore.getState().byLocation[KB]).toMatchObject({ activeWorktree: '/b', worktrees: [wt('/b'), wt('/b/.wt/x')] });
    expect(useBeadsStore.getState().byLocation[KB]?.error ?? null).toBeNull();
    h.setActiveWorktreeAt.mockClear();
    h.setActiveWorktree.mockClear();
    useWorktreeStore.getState().setWorktree(KB, '/b/.wt/x');
    expect(h.setActiveWorktreeAt).toHaveBeenCalledWith({ hostId: 'local', root: '/b' }, '/b/.wt/x');
    expect(h.setActiveWorktree).not.toHaveBeenCalledWith('B', expect.anything());
  });
});

describe('a home on another host no connected project is at, shown through the showing project\'s presence THERE', () => {
  it('is read and told its selection by location while that presence is connected, whatever the showing project\'s own host does', async () => {
    const FAR = { hostId: 'h-other', root: '/b' };
    h.listWorktrees.mockImplementation(async (projectId: string) => {
      if (useSessionStore.getState().statuses[projectId]?.state !== 'connected') throw new Error(`session gone: ${projectId}`);
      return [wt('/a')];
    });
    h.location.listWorktrees.mockResolvedValue([wt('/b'), wt('/b/.wt/x')]);
    // B's project folder is /b on h-other; A follows its tab there. B was never opened.
    seedProjects([localProject('A', '/a', { mode: 'follow' }), { ...localProject('B', '/b'), home: FAR }], 'A');
    useAgentWindowsStore.getState().set('A', new Set(['w']), { w: FAR });
    useWorkspaceTabsStore.getState().setActive('A', 'agent:w');
    // A's own presence alone reaches nothing on h-other: nothing is read there, by location or through B.
    useSessionStore.setState({ statuses: { A: { state: 'connected', since: '' } } } as never);
    dispose = initPanelDataSync();
    await flush();
    expect(h.location.listWorktrees).not.toHaveBeenCalled();
    expect(h.listWorktrees).not.toHaveBeenCalledWith('B');

    // A's presence on h-other connects, and A's own host goes down: read and told by location all the same.
    useSessionStore.setState({
      statuses: { A: { state: 'disconnected', since: '' }, 'A\u0000h-other': { state: 'connected', since: '' } },
    } as never);
    await flush();
    const KB = keyAt('/b', 'h-other');
    expect(h.location.listWorktrees).toHaveBeenCalledWith(FAR);
    expect(h.listWorktrees).not.toHaveBeenCalledWith('B');
    expect(useWorktreeStore.getState().byLocation[KB]).toMatchObject({ activeWorktree: '/b' });
    h.setActiveWorktreeAt.mockClear();
    h.setActiveWorktree.mockClear();
    useWorktreeStore.getState().setWorktree(KB, '/b/.wt/x');
    expect(h.setActiveWorktreeAt).toHaveBeenCalledWith(FAR, '/b/.wt/x');
    expect(h.setActiveWorktree).not.toHaveBeenCalledWith('B', expect.anything());
  });
});

describe('a kept location shown again re-sends its selection (the extra worktree watch resumes)', () => {
  it('show, hide, show with a chosen worktree tells main the selection again', async () => {
    h.listWorktrees.mockResolvedValue([wt('/a')]);
    h.location.listWorktrees.mockResolvedValue([wt('/b'), wt('/elsewhere/x')]);
    seedProjects([localProject('A', '/a', { mode: 'follow' }), localProject('B', '/b')], 'A');
    useAgentWindowsStore.getState().set('A', new Set(['w']), { w: { hostId: 'local', root: '/b' } });
    useWorkspaceTabsStore.getState().setActive('A', 'agent:w');
    useSessionStore.setState({ statuses: { A: { state: 'connected', since: '' } } } as never);
    dispose = initPanelDataSync();
    await flush();
    const KB = keyAt('/b');
    useWorktreeStore.getState().setWorktree(KB, '/elsewhere/x');
    expect(h.setActiveWorktreeAt).toHaveBeenLastCalledWith({ hostId: 'local', root: '/b' }, '/elsewhere/x');
    // Hide: a tab that is no window there; the slice is kept (a window still lives there) but unwatched in main.
    useWorkspaceTabsStore.getState().setActive('A', 'term:none');
    await flush();
    expect(useWorktreeStore.getState().byLocation[KB]?.activeWorktree).toBe('/elsewhere/x');
    h.setActiveWorktreeAt.mockClear();
    // Show again: the kept selection is valid, so no transition fires; it must be sent anyway.
    useWorkspaceTabsStore.getState().setActive('A', 'agent:w');
    await flush();
    expect(h.setActiveWorktreeAt).toHaveBeenCalledWith({ hostId: 'local', root: '/b' }, '/elsewhere/x');
  });
});

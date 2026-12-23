// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchCategory } from '@shared/watch/policy';

/**
 * The workgraph follows the selected directory (worktree or an agent tab's directory): a selection move
 * reloads it, and a `.beads` watch event reloads it only when it concerns the shown directory.
 */

type Listener = (event: { projectId: string; worktreePath?: string; categories: WatchCategory[]; paths: string[] }) => void;

const h = vi.hoisted(() => {
  const subs = new Set<(s: unknown) => void>();
  const state = { statuses: {} as Record<string, unknown> };
  return {
    state,
    sessionStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), {
      getState: () => state,
      subscribe: (l: (s: unknown) => void) => (subs.add(l), () => subs.delete(l)),
    }),
    watchListener: { current: null as Listener | null },
    beadsLoad: vi.fn().mockResolvedValue(undefined),
    beadsSlice: { current: undefined as { base: string | null } | undefined },
    changesRefresh: vi.fn().mockResolvedValue(undefined),
    setActiveWorktree: vi.fn(),
  };
});

// The REAL projects store: the navigation value (which location the panels show) derives from it.
vi.mock('@renderer/providerClient', async () => {
  const real = await vi.importActual<typeof import('@renderer/providerClient/projectsStore')>(
    '@renderer/providerClient/projectsStore',
  );
  return {
    agentCockpit: {
      watch: { setActiveWorktree: h.setActiveWorktree, setActiveWorktreeAt: vi.fn().mockResolvedValue(undefined), holdPanelLocation: vi.fn().mockResolvedValue(undefined) },
      agent: { list: vi.fn().mockResolvedValue([]), statusWatch: vi.fn().mockResolvedValue([]), reconcilePanes: vi.fn().mockResolvedValue(null) },
      events: { onAgentPanes: vi.fn(() => () => {}) },
      provider: { listWorktrees: vi.fn().mockResolvedValue([]) },
    },
    useSessionStore: h.sessionStore,
    useProjectsStore: real.useProjectsStore,
  };
});
vi.mock('@renderer/changes', () => ({
  useChangesStore: { getState: () => ({ clearForDisconnect: vi.fn(), evict: vi.fn(), refresh: h.changesRefresh }) },
}));
vi.mock('@renderer/beads', () => ({
  useBeadsStore: {
    getState: () => ({
      clearForDisconnect: vi.fn(),
      evict: vi.fn(),
      load: h.beadsLoad,
      byLocation: h.beadsSlice.current ? { [keyAt('/repo')]: h.beadsSlice.current } : {},
    }),
  },
}));
vi.mock('@renderer/watch/hub', () => ({
  subscribeWatch: vi.fn((sub: { onEvent: Listener }) => {
    h.watchListener.current = sub.onEvent;
    return () => {};
  }),
}));
vi.mock('@renderer/tmux/controlSession', () => ({ teardownControlSession: vi.fn() }));
vi.mock('@renderer/terminal/terminalRegistry', () => ({ disposeProject: vi.fn() }));

import { initPanelDataSync } from './panelDataSync';
import { useWorktreeStore } from '@renderer/worktree/worktreeStore';
import { keyAt, localProject, seedProjects } from '@renderer/testing/locationFixtures';

/** The project's home: its panels show it (pinned to the home). */
const K = keyAt('/repo');

const wt = (path: string) => ({ path, branch: 'main', head: 'abc', locked: false, prunable: false, detached: false });
/** A selection in one change: `/repo` is the default (the first worktree), any other directory one the user chose
 *  (`chosen`, what `setWorktree` records for it; panelDataSync.selectionBase.test.ts drives the real action). */
const select = (active: string | null): void =>
  useWorktreeStore.setState({
    byLocation: { [K]: { worktrees: [wt('/repo')], activeWorktree: active, chosen: active !== null && active !== '/repo', loading: false } },
  });
const fire = (over: { worktreePath?: string; categories?: WatchCategory[] }): void =>
  h.watchListener.current!({ projectId: 'p', categories: ['beads'], paths: ['.beads/issues.jsonl'], ...over });

let dispose: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  h.beadsSlice.current = undefined;
  useWorktreeStore.setState({ byLocation: {} });
  seedProjects([localProject('p', '/repo')], 'p');
  h.state.statuses = { p: { state: 'connected', since: '' } };
  dispose = initPanelDataSync();
  // The connected project's location was loaded on start; the cases below start from there.
  h.beadsLoad.mockClear();
  h.changesRefresh.mockClear();
});
afterEach(() => dispose());

describe('workgraph follows the selected directory', () => {
  it('reloads when the selection moves to a directory it is not showing, and not when it moves to what it shows', () => {
    h.beadsSlice.current = { base: null };
    select('/repo'); // null -> the primary worktree: the project root, already shown
    expect(h.beadsLoad).not.toHaveBeenCalled();
    select('/elsewhere/agent');
    expect(h.beadsLoad).toHaveBeenCalledWith(K);
    expect(h.setActiveWorktree).toHaveBeenLastCalledWith('p', '/elsewhere/agent');
  });

  it('does not reload when it already shows the directory that was selected', () => {
    h.beadsSlice.current = { base: '/elsewhere/agent' };
    select('/elsewhere/agent');
    expect(h.beadsLoad).not.toHaveBeenCalled();
  });

  it('reloads on a .beads event tagged with the shown directory, ignores one tagged with another', () => {
    select('/elsewhere/agent');
    h.beadsLoad.mockClear();
    fire({ worktreePath: '/elsewhere/other' });
    expect(h.beadsLoad).not.toHaveBeenCalled();
    fire({ worktreePath: '/elsewhere/agent/' });
    expect(h.beadsLoad).toHaveBeenCalledTimes(1);
  });

  it('reloads on an untagged event while the root (or a directory inside it) is shown, not for one outside it', () => {
    select('/repo');
    fire({});
    expect(h.beadsLoad).toHaveBeenCalledTimes(1);
    select('/repo/.worktrees/feature');
    h.beadsLoad.mockClear();
    fire({});
    expect(h.beadsLoad).toHaveBeenCalledTimes(1);
    select('/elsewhere/agent');
    h.beadsLoad.mockClear();
    fire({});
    expect(h.beadsLoad).not.toHaveBeenCalled();
  });

  it('ignores a tagged event while the root is shown (a leftover from a worktree no longer selected)', () => {
    select('/repo');
    fire({ worktreePath: '/elsewhere/agent' });
    expect(h.beadsLoad).not.toHaveBeenCalled();
  });

  it('still routes working-tree events to Changes', () => {
    select('/repo');
    fire({ categories: ['working-tree'] });
    expect(h.changesRefresh).toHaveBeenCalledWith(K);
  });
});

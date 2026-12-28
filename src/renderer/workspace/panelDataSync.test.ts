// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ConnectionStatus } from '@shared/providers/types';

/**
 * Regression coverage for local_repo_explorer-j4p3: a BACKGROUNDED project's
 * terminal and panel data must be torn down the moment ITS OWN connection
 * status goes disconnected/failed, not deferred until it's next activated. A
 * mechanism gated on `activeId` could never observe that transition for a
 * project that wasn't active at the time, because `projectsStore.activate()`
 * only updates `activeId` after the reconnect already fully succeeded.
 */

interface FakeStore<T> {
  (selector: (s: T) => unknown): unknown;
  getState: () => T;
  setState: (partial: Partial<T>) => void;
  subscribe: (listener: (s: T) => void) => () => void;
}

function makeStore<T extends object>(initial: T): FakeStore<T> {
  let state = initial;
  const listeners = new Set<(s: T) => void>();
  const store = ((selector: (s: T) => unknown) => selector(state)) as FakeStore<T>;
  store.getState = () => state;
  store.setState = (partial) => {
    state = { ...state, ...partial };
    for (const l of listeners) l(state);
  };
  store.subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  return store;
}

const {
  sessionStore,
  mockWorktreeClear,
  mockWorktreeEvict,
  mockLoadWorktrees,
  mockChangesClear,
  mockChangesEvict,
  mockBeadsClear,
  mockBeadsEvict,
  mockAgentList,
  mockStatusWatch,
  mockDisposeProject,
  mockReconcilePanes,
  mockOnAgentPanes,
  mockSetActiveWorktree,
  mockChangesRefresh,
  mockBeadsLoad,
  watchListener,
  mockSetActiveWorktreeAt,
  mockHoldPanelLocation,
  worktreeSlices,
} = vi.hoisted(() => ({
  /** What the (mocked) worktree store holds slices for, by location key. */
  worktreeSlices: { current: {} as Record<string, unknown> },
  sessionStore: makeStore<{ statuses: Record<string, ConnectionStatus> }>({ statuses: {} }),
  mockWorktreeClear: vi.fn(),
  mockWorktreeEvict: vi.fn(),
  mockLoadWorktrees: vi.fn().mockResolvedValue(undefined),
  mockChangesClear: vi.fn(),
  mockChangesEvict: vi.fn(),
  mockBeadsClear: vi.fn(),
  mockBeadsEvict: vi.fn(),
  mockAgentList: vi.fn(),
  mockStatusWatch: vi.fn(),
  mockDisposeProject: vi.fn(),
  mockReconcilePanes: vi.fn(),
  mockOnAgentPanes: vi.fn(),
  mockSetActiveWorktree: vi.fn(),
  mockChangesRefresh: vi.fn().mockResolvedValue(undefined),
  mockBeadsLoad: vi.fn().mockResolvedValue(undefined),
  watchListener: { current: null as ((e: unknown) => void) | null },
  mockSetActiveWorktreeAt: vi.fn().mockResolvedValue(undefined),
  mockHoldPanelLocation: vi.fn().mockResolvedValue(undefined),
}));

// The REAL projects store: the navigation value (which location each project's panels show) derives from it.
vi.mock('@renderer/providerClient', async () => {
  const real = await vi.importActual<typeof import('@renderer/providerClient/projectsStore')>(
    '@renderer/providerClient/projectsStore',
  );
  return {
    agentCockpit: {
      watch: { setActiveWorktree: mockSetActiveWorktree, setActiveWorktreeAt: mockSetActiveWorktreeAt, holdPanelLocation: mockHoldPanelLocation },
      agent: { list: mockAgentList, statusWatch: mockStatusWatch, reconcilePanes: mockReconcilePanes },
      events: { onAgentPanes: mockOnAgentPanes },
    },
    useSessionStore: sessionStore,
    useProjectsStore: real.useProjectsStore,
  };
});

vi.mock('@renderer/worktree/worktreeStore', () => ({
  selectionBase: () => null,
  useWorktreeStore: {
    getState: () => ({
      byLocation: worktreeSlices.current,
      clearForDisconnect: mockWorktreeClear,
      evict: mockWorktreeEvict,
      loadWorktrees: mockLoadWorktrees,
    }),
    subscribe: vi.fn(() => () => {}),
  },
}));

vi.mock('@renderer/changes', () => ({
  useChangesStore: {
    getState: () => ({
      clearForDisconnect: mockChangesClear,
      evict: mockChangesEvict,
      refresh: mockChangesRefresh,
    }),
  },
}));

vi.mock('@renderer/beads', () => ({
  useBeadsStore: {
    getState: () => ({
      clearForDisconnect: mockBeadsClear,
      evict: mockBeadsEvict,
      load: mockBeadsLoad,
    }),
  },
}));

vi.mock('@renderer/watch/hub', () => ({
  subscribeWatch: vi.fn((sub: { onEvent: (e: unknown) => void }) => {
    watchListener.current = sub.onEvent;
    return () => {};
  }),
}));

vi.mock('@renderer/terminal/terminalRegistry', () => ({ disposeProject: mockDisposeProject }));

import { initPanelDataSync } from './panelDataSync';
import { useProjectsStore as projectsStore } from '@renderer/providerClient/projectsStore';
import { keyAt, localProject, muxSnapshot, terminalOn } from '@renderer/testing/locationFixtures';
import { useTerminalWindowsStore } from '@renderer/windows/terminalWindowsStore';
import { useTerminalFoldersStore } from '@renderer/windows/terminalFoldersStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { useHarnessStore } from '@renderer/agent/harnessStore';
import { useAttentionStore } from '@renderer/agent/attentionStore';
import { selectTerminalEpoch, useTerminalEpochStore } from '@renderer/terminal/terminalEpochStore';
import { useMuxTopologyStore } from '@renderer/terminal/muxTopologyStore';
import { registerUnifiedSelect, requestUnifiedSelect, resetUnifiedSelectForTest } from './unifiedTabNav';
import type { AgentHostInfo } from '@shared/agent/types';
import type { AgentPanesReport } from '@shared/agent/panes';
import { useAgentPanesStore } from '@renderer/agent/agentPanesStore';
import { usePanelWatchStore } from './panelWatchStore';

function status(state: ConnectionStatus['state']): ConnectionStatus {
  return { state, since: new Date(0).toISOString() };
}

beforeEach(() => {
  vi.clearAllMocks();
  worktreeSlices.current = {};
  mockAgentList.mockResolvedValue([]);
  mockStatusWatch.mockResolvedValue([]);
  mockReconcilePanes.mockResolvedValue(null);
  mockOnAgentPanes.mockReturnValue(() => {});
  useAgentPanesStore.setState({ byProject: {}, pending: {} });
  useAttentionStore.setState({ byProject: {} });
  useTerminalEpochStore.setState({ epochs: {}, retired: {} });
  useHarnessStore.setState({ byProject: {} });
  sessionStore.setState({ statuses: {} });
  projectsStore.setState({ projects: [{ id: 'active-project' }, { id: 'bg-project' }] });
});

describe('panelDataSync: terminal teardown on disconnect', () => {
  it("retires a backgrounded project's terminals on its OWN disconnect, independent of which project is active", () => {
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'bg-project': status('connected') } });
      expect(mockDisposeProject).not.toHaveBeenCalled();

      sessionStore.setState({ statuses: { 'bg-project': status('disconnected') } });
      expect(mockDisposeProject).toHaveBeenCalledWith('bg-project');
      expect(mockDisposeProject).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it('also tears down on a failed transition', () => {
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { p: status('connected') } });
      sessionStore.setState({ statuses: { p: status('failed') } });
      expect(mockDisposeProject).toHaveBeenCalledWith('p');
    } finally {
      off();
    }
  });

  it('does not tear down on a connect transition, and clears the other panel stores too', () => {
    const off = initPanelDataSync();
    try {
      projectsStore.setState({ projects: [localProject('p', '/p')] });
      sessionStore.setState({ statuses: { p: status('connected') } });
      expect(mockDisposeProject).not.toHaveBeenCalled();
      expect(mockLoadWorktrees).toHaveBeenCalledWith(keyAt('/p'));

      sessionStore.setState({ statuses: { p: status('disconnected') } });
      expect(mockWorktreeClear).toHaveBeenCalledWith(keyAt('/p'));
      expect(mockChangesClear).toHaveBeenCalledWith(keyAt('/p'));
      expect(mockBeadsClear).toHaveBeenCalledWith(keyAt('/p'));
      expect(mockDisposeProject).toHaveBeenCalledWith('p');
    } finally {
      off();
    }
  });
});

describe('panelDataSync: the one presence store also holds presences on other hosts, which are not projects', () => {
  const OTHER = 'p\u0000h2';

  it('a presence on another host connecting loads nothing and its drop tears nothing down (its teardown is its own feed’s)', () => {
    const off = initPanelDataSync();
    try {
      projectsStore.setState({ projects: [localProject('p', '/p')] });
      sessionStore.setState({ statuses: { p: status('connected') } });
      vi.clearAllMocks();
      mockAgentList.mockResolvedValue([]);
      mockStatusWatch.mockResolvedValue([]);
      mockReconcilePanes.mockResolvedValue(null);

      sessionStore.setState({ statuses: { p: status('connected'), [OTHER]: status('connected') } });
      // Nothing is loaded for a scope id: no agent listing, no attention feed, no pane reconcile, no worktrees.
      expect(mockAgentList).not.toHaveBeenCalled();
      expect(mockStatusWatch).not.toHaveBeenCalled();
      expect(mockReconcilePanes).not.toHaveBeenCalled();
      expect(mockLoadWorktrees).not.toHaveBeenCalled();
      expect(selectTerminalEpoch(OTHER)(useTerminalEpochStore.getState())).toBe(selectTerminalEpoch('never')(useTerminalEpochStore.getState()));

      sessionStore.setState({ statuses: { p: status('connected'), [OTHER]: status('failed') } });
      // The project's own terminals, panels and agent tabs are untouched, and nothing is disposed under the scope id.
      expect(mockDisposeProject).not.toHaveBeenCalled();
      expect(mockWorktreeClear).not.toHaveBeenCalled();
      expect(mockChangesClear).not.toHaveBeenCalled();
      expect(mockBeadsClear).not.toHaveBeenCalled();
      expect(useTerminalEpochStore.getState().retired).toEqual({});
    } finally {
      off();
    }
  });

  it('the project folder’s own drop tears down that project only, and leaves the other host’s status as main reported it', () => {
    const off = initPanelDataSync();
    try {
      projectsStore.setState({ projects: [localProject('p', '/p')] });
      sessionStore.setState({ statuses: { p: status('connected'), [OTHER]: status('connected') } });
      sessionStore.setState({ statuses: { p: status('disconnected'), [OTHER]: status('connected') } });
      expect(mockDisposeProject).toHaveBeenCalledTimes(1);
      expect(mockDisposeProject).toHaveBeenCalledWith('p');
      expect(sessionStore.getState().statuses[OTHER]?.state).toBe('connected');
      expect(useTerminalEpochStore.getState().retired[OTHER]).toBeUndefined();
    } finally {
      off();
    }
  });
});

describe('panelDataSync: mux terminals are retired by a disconnect and re-acquired on reconnect (UT17)', () => {
  it('disposes the project\'s terminals on ITS disconnect edge and bumps the epoch only once it is connected again', () => {
    const off = initPanelDataSync();
    try {
      const epoch = (): number => selectTerminalEpoch('bg-project')(useTerminalEpochStore.getState());
      sessionStore.setState({ statuses: { 'bg-project': status('connected') } });
      expect(mockDisposeProject).not.toHaveBeenCalled();
      expect(epoch()).toBe(0); // a first connect retires nothing, so mounted views are not churned
      sessionStore.setState({ statuses: { 'bg-project': status('disconnected') } });
      expect(mockDisposeProject).toHaveBeenCalledWith('bg-project');
      expect(epoch()).toBe(0); // not while it cannot open anything
      sessionStore.setState({ statuses: { 'bg-project': status('connected') } });
      expect(epoch()).toBe(1);
      // Another project's epoch is its own.
      expect(selectTerminalEpoch('active-project')(useTerminalEpochStore.getState())).toBe(0);
    } finally {
      off();
    }
  });

  it('forgets a mux start failure on the disconnect edge, so the next connection reads again', () => {
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'mux-project': status('connected') } });
      useMuxTopologyStore.getState().failLoad('mux-project', 'cockpit-mux could not start');
      sessionStore.setState({ statuses: { 'mux-project': status('disconnected') } });
      expect(useMuxTopologyStore.getState().loadError['mux-project']).toBeUndefined();
    } finally {
      off();
      useMuxTopologyStore.getState().evict('mux-project');
    }
  });
});

const host = (agentId: string, over: Partial<AgentHostInfo> = {}): AgentHostInfo => ({
  agentId,
  harness: 'claude',
  root: '/repo',
  title: `Session ${agentId}`,
  startedAt: 1,
  sessionId: null,
  ...over,
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};
const tabs = (projectId: string): string[] =>
  (useHarnessStore.getState().byProject[projectId]?.tabs ?? []).map((t) => t.agentId);

describe('panelDataSync: harness tabs follow the registry and the connection', () => {
  it('reopens one tab per listed host on the connected edge, live or ended, without duplicating on reconnect (HT3)', async () => {
    mockAgentList.mockResolvedValue([host('a1'), host('a2', { sessionId: 'S2' })]);
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'active-project': status('connected') } });
      await flush();
      expect(mockAgentList).toHaveBeenCalledWith('active-project');
      expect(tabs('active-project')).toEqual(['a1', 'a2']);
      expect(useHarnessStore.getState().byProject['active-project']).toMatchObject({
        active: 'a1',
        tabs: [{ title: 'Session a1' }, { sessionId: 'S2', harness: 'claude' }],
      });
      // A tab the user picked stays picked when the registry is read again.
      useHarnessStore.getState().setActive('active-project', 'a2');
      sessionStore.setState({ statuses: { 'active-project': status('connecting') } });
      sessionStore.setState({ statuses: { 'active-project': status('connected') } });
      await flush();
      expect(tabs('active-project')).toEqual(['a1', 'a2']);
      expect(useHarnessStore.getState().byProject['active-project']?.active).toBe('a2');
    } finally {
      off();
    }
  });

  it('clears the tabs on the disconnect edge and evicts them on removal; main is never asked to stop (HT12)', async () => {
    mockAgentList.mockResolvedValue([host('a1')]);
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'active-project': status('connected'), 'bg-project': status('connected') } });
      await flush();
      expect(tabs('active-project')).toEqual(['a1']);
      expect(tabs('bg-project')).toEqual(['a1']);
      sessionStore.setState({ statuses: { 'active-project': status('disconnected'), 'bg-project': status('connected') } });
      expect(tabs('active-project')).toEqual([]);
      expect(tabs('bg-project')).toEqual(['a1']);
      projectsStore.setState({ projects: [{ id: 'active-project' }] });
      expect(useHarnessStore.getState().byProject['bg-project']).toBeUndefined();
    } finally {
      off();
    }
  });

  it("a project's agent tabs come back on its reconnect in their saved places, when main lists the sessions it remembered (their brokers were gone)", async () => {
    const { composeStrip, tabKeyId, useWorkspaceTabsStore } = await import('./workspaceTabsStore');
    const P = 'bg-project'; // never the active project: the edge is this project's own status
    const strip = (): string[] => {
      const slice = useHarnessStore.getState().byProject[P];
      const keys = (slice?.tabs ?? []).map((t) => ({ kind: 'agent' as const, id: t.agentId }));
      const saved = useWorkspaceTabsStore.getState().byProject[P]?.order ?? [];
      return composeStrip(saved, [{ keys, authoritative: slice?.loaded === true, owns: (id) => id.startsWith('agent:') }]).strip.map(tabKeyId);
    };
    mockAgentList.mockResolvedValue([host('a1'), host('a2'), host('a3')]);
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { [P]: status('connected') } });
      await flush();
      // The user's own arrangement and active tab.
      useWorkspaceTabsStore.getState().setOrder(P, ['agent:a3', 'agent:a1', 'agent:a2']);
      useWorkspaceTabsStore.getState().setActive(P, 'agent:a1');
      expect(strip()).toEqual(['agent:a3', 'agent:a1', 'agent:a2']);

      sessionStore.setState({ statuses: { [P]: status('disconnected') } });
      expect(tabs(P)).toEqual([]);
      // Nothing is known while disconnected: the saved order is kept, no tab is shown.
      expect(strip()).toEqual([]);
      expect(useWorkspaceTabsStore.getState().byProject[P]?.order).toEqual(['agent:a3', 'agent:a1', 'agent:a2']);

      // The helper lost every broker meanwhile. Main started a1 and a3 again under their own ids and lists a2,
      // which it could not start, as not running (no start time). a2 was closed by nobody, so it is still a tab.
      mockAgentList.mockResolvedValue([host('a1', { startedAt: 9 }), host('a3', { startedAt: 9 }), host('a2', { startedAt: null })]);
      sessionStore.setState({ statuses: { [P]: status('connected') } });
      await flush();
      expect(mockAgentList).toHaveBeenCalledTimes(2);
      expect(strip()).toEqual(['agent:a3', 'agent:a1', 'agent:a2']);
      // Restoring selected nothing and moved nothing.
      expect(useWorkspaceTabsStore.getState().byProject[P]).toEqual({ order: ['agent:a3', 'agent:a1', 'agent:a2'], active: 'agent:a1' });
      expect(useHarnessStore.getState().byProject['active-project']).toBeUndefined();

      // A session the user closed is not listed by main any more: only then does its saved place go.
      sessionStore.setState({ statuses: { [P]: status('disconnected') } });
      mockAgentList.mockResolvedValue([host('a1'), host('a3')]);
      sessionStore.setState({ statuses: { [P]: status('connected') } });
      await flush();
      expect(strip()).toEqual(['agent:a3', 'agent:a1']);
    } finally {
      off();
      useWorkspaceTabsStore.getState().evict(P);
    }
  });

  it('evicts the saved tab order and names with the other slices when a project is removed', async () => {
    const { useWorkspaceTabsStore } = await import('./workspaceTabsStore');
    const off = initPanelDataSync();
    try {
      projectsStore.setState({ projects: [{ id: 'gone' }, { id: 'kept' }] });
      useWorkspaceTabsStore.getState().setOrder('gone', ['agent:x']);
      useWorkspaceTabsStore.getState().setOrder('kept', ['agent:y']);
      projectsStore.setState({ projects: [{ id: 'kept' }] });
      expect(useWorkspaceTabsStore.getState().byProject.gone).toBeUndefined();
      expect(useWorkspaceTabsStore.getState().byProject.kept).toBeDefined();
    } finally {
      off();
    }
  });

  it("forgets a removed project's recent Run commands and keeps the others'", async () => {
    const { useRunHistoryStore } = await import('../run/runHistoryStore');
    const off = initPanelDataSync();
    try {
      projectsStore.setState({ projects: [{ id: 'gone' }, { id: 'kept' }] });
      useRunHistoryStore.getState().recordRun('gone', 'npm test');
      useRunHistoryStore.getState().recordRun('kept', 'make');
      projectsStore.setState({ projects: [{ id: 'kept' }] });
      expect(useRunHistoryStore.getState().recent.gone).toBeUndefined();
      expect(useRunHistoryStore.getState().activity.gone).toBeUndefined();
      expect(useRunHistoryStore.getState().recent.kept).toEqual(['make']);
    } finally {
      off();
    }
  });

  it('a disconnect/reconnect before the restore settles leaves the project not loaded (agents not authoritative)', async () => {
    let answer: (hosts: AgentHostInfo[]) => void = () => {};
    mockAgentList.mockImplementation(() => new Promise((r) => (answer = r)));
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { p: status('connected') } });
      await flush();
      sessionStore.setState({ statuses: { p: status('disconnected') } });
      sessionStore.setState({ statuses: { p: status('connected') } });
      expect(useHarnessStore.getState().byProject.p?.loaded ?? false).toBe(false);
      answer([host('a1')]);
      await flush();
      expect(useHarnessStore.getState().byProject.p?.loaded).toBe(true);
    } finally {
      off();
    }
  });

  it('does not restore into a project that disconnected while the listing was in flight', async () => {
    let answer: (hosts: AgentHostInfo[]) => void = () => {};
    mockAgentList.mockImplementation(() => new Promise((r) => (answer = r)));
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { p: status('connected') } });
      sessionStore.setState({ statuses: { p: status('disconnected') } });
      answer([host('late')]);
      await flush();
      expect(tabs('p')).toEqual([]);
    } finally {
      off();
    }
  });

  it('asks for the sessions of a remote project on every connect, so a reconnect finds them again', async () => {
    projectsStore.setState({ projects: [{ id: 'remote-project', connection: { kind: 'remote' } }] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'remote-project': status('connected') } });
      await flush();
      expect(mockAgentList).toHaveBeenCalledWith('remote-project');
      sessionStore.setState({ statuses: { 'remote-project': status('disconnected') } });
      sessionStore.setState({ statuses: { 'remote-project': status('connected') } });
      await flush();
      expect(mockAgentList).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });
});

describe('panelDataSync: the per-host attention feed', () => {
  const att = (rev: number) => ({ state: 'needs-you' as const, pending: 1, title: 'Run', rev, link: 'attached' as const });

  it("the project folder's host going down leaves the project's agent on another host: its tab and its status stay", async () => {
    const P = 'bg-project';
    mockAgentList.mockResolvedValue([host('a-home')]);
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { [P]: status('connected') } });
      await flush();
      // An agent of the same project that runs on another host (its tab names that host).
      useHarnessStore.getState().addTab(P, { agentId: 'a-far', title: 'Far', harness: 'codex', sessionId: null, cwd: '/srv/app', hostId: 'h-b' }, false);
      useAttentionStore.getState().apply(P, 'a-home', att(1));
      useAttentionStore.getState().apply(P, 'a-far', att(1));
      expect(tabs(P)).toEqual(['a-home', 'a-far']);

      sessionStore.setState({ statuses: { [P]: status('disconnected') } });
      expect(tabs(P)).toEqual(['a-far']);
      expect(Object.keys(useAttentionStore.getState().byProject[P]?.byAgent ?? {})).toEqual(['a-far']);
    } finally {
      off();
      useHarnessStore.setState({ byProject: {} });
      useAttentionStore.setState({ byProject: {} });
    }
  });

  it('starts the feed on a connect, local or remote', () => {
    projectsStore.setState({
      projects: [{ id: 'bg-project', connection: { kind: 'local' } }, { id: 'rem', connection: { kind: 'remote' } }],
    });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'bg-project': status('connected'), rem: status('connected') } });
      expect(mockStatusWatch).toHaveBeenCalledTimes(2);
      expect(mockStatusWatch).toHaveBeenCalledWith('bg-project');
      expect(mockStatusWatch).toHaveBeenCalledWith('rem');
    } finally {
      off();
    }
  });

  it("clears a project's feed on its OWN disconnect and evicts it when the project is removed", () => {
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'bg-project': status('connected'), 'active-project': status('connected') } });
      useAttentionStore.getState().apply('bg-project', 'a', att(1));
      useAttentionStore.getState().apply('active-project', 'a', att(2));
      sessionStore.setState({ statuses: { 'bg-project': status('disconnected'), 'active-project': status('connected') } });
      expect(useAttentionStore.getState().byProject['bg-project']).toBeUndefined();
      expect(useAttentionStore.getState().byProject['active-project']).toBeDefined();
      projectsStore.setState({ projects: [{ id: 'bg-project' }] });
      expect(useAttentionStore.getState().byProject['active-project']).toBeUndefined();
    } finally {
      off();
    }
  });

  it('drops a held notification click-selection when the project is removed', () => {
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'bg-project': status('connected'), 'active-project': status('connected') } });
      requestUnifiedSelect('active-project', 'agent:a');
      projectsStore.setState({ projects: [{ id: 'bg-project' }] });
      const select = vi.fn();
      registerUnifiedSelect('active-project', { select, order: () => ['agent:a'], activeId: () => null });
      expect(select).not.toHaveBeenCalled();
    } finally {
      resetUnifiedSelectForTest();
      off();
    }
  });
});

describe('panelDataSync: agent panes in the cockpit mux follow the connection', () => {
  const report = (projectId: string): AgentPanesReport => ({
    projectId,
    supported: true,
    canCreate: true,
    created: [],
    panes: [{ agentId: 'a1', key: 'agent:a1', state: 'live', paneId: 'pa1', sessionId: 's', windowId: 'w1', logicalSessionId: 'L' }],
  });

  it('asks main to reconcile on a local connect (pending until it answers), applies pushes, clears on disconnect, evicts on removal', async () => {
    let answer!: (r: AgentPanesReport) => void;
    mockReconcilePanes.mockReturnValue(new Promise((r) => (answer = r)));
    const off = initPanelDataSync();
    try {
      expect(mockOnAgentPanes).toHaveBeenCalledTimes(1);
      sessionStore.setState({ statuses: { 'bg-project': status('connected') } });
      expect(mockReconcilePanes).toHaveBeenCalledWith('bg-project');
      expect(useAgentPanesStore.getState().pending['bg-project']).toBe(true);
      answer(report('bg-project'));
      await flush();
      expect(useAgentPanesStore.getState().pending['bg-project']).toBeUndefined();
      expect(useAgentPanesStore.getState().byProject['bg-project']).toEqual(report('bg-project'));
      // A push from main (a pane created or ended) is applied by the subscription.
      const push = mockOnAgentPanes.mock.calls[0]![0] as (r: AgentPanesReport) => void;
      push({ ...report('bg-project'), canCreate: false });
      expect(useAgentPanesStore.getState().byProject['bg-project']!.canCreate).toBe(false);
      sessionStore.setState({ statuses: { 'bg-project': status('disconnected') } });
      expect(useAgentPanesStore.getState().byProject['bg-project']).toBeUndefined();
      useAgentPanesStore.getState().apply(report('bg-project'));
      projectsStore.setState({ projects: [{ id: 'active-project' }] });
      expect(useAgentPanesStore.getState().byProject['bg-project']).toBeUndefined();
    } finally {
      off();
    }
  });

  it('asks for a remote project\'s panes too', () => {
    projectsStore.setState({ projects: [{ id: 'active-project' }, { id: 'bg-project', connection: { kind: 'remote' } }] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { 'bg-project': status('connected') } });
      expect(mockReconcilePanes).toHaveBeenCalledWith('bg-project');
    } finally {
      off();
    }
  });
});

describe('panelDataSync: panel data by location', () => {
  const HOME = keyAt('/shared');
  const X = { hostId: 'local', root: '/elsewhere/agent' };
  const KX = keyAt('/elsewhere/agent');

  function showWindow(projectId: string, agentId: string | null): void {
    useWorkspaceTabsStore.setState((s) => ({
      byProject: { ...s.byProject, [projectId]: { order: agentId ? [`agent:${agentId}`] : [], active: agentId ? `agent:${agentId}` : null } },
    }));
  }

  beforeEach(() => {
    useWorkspaceTabsStore.setState({ byProject: {} });
    useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  });

  it('keeps a location two projects are at loaded while either is connected, and clears it only when both are not', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared'), localProject('b', '/shared')] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected') } });
      expect(mockLoadWorktrees).toHaveBeenCalledWith(HOME);
      sessionStore.setState({ statuses: { a: status('disconnected'), b: status('connected') } });
      expect(mockWorktreeClear).not.toHaveBeenCalled();
      sessionStore.setState({ statuses: { a: status('disconnected'), b: status('disconnected') } });
      expect(mockWorktreeClear).toHaveBeenCalledWith(HOME);
      expect(mockChangesClear).toHaveBeenCalledWith(HOME);
      expect(mockBeadsClear).toHaveBeenCalledWith(HOME);
    } finally {
      off();
    }
  });

  it('follows the active agent window: loads and holds its location, releases it on a terminal tab and keeps its data while the window exists', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useAgentWindowsStore.setState({ byProject: { a: new Set(['w1']) }, locations: { a: { w1: X } } });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(mockLoadWorktrees).toHaveBeenCalledWith(HOME);
      expect(mockHoldPanelLocation).not.toHaveBeenCalled();

      showWindow('a', 'w1');
      expect(mockLoadWorktrees).toHaveBeenCalledWith(KX);
      expect(mockBeadsLoad).toHaveBeenCalledWith(KX);
      expect(mockHoldPanelLocation).toHaveBeenLastCalledWith('a', X);

      mockLoadWorktrees.mockClear();
      showWindow('a', null);
      expect(mockHoldPanelLocation).toHaveBeenLastCalledWith('a', null);
      // Still a window's location: kept (no spinner when shown again), neither cleared nor evicted.
      expect(mockWorktreeClear).not.toHaveBeenCalledWith(KX);
      expect(mockWorktreeEvict).not.toHaveBeenCalledWith(KX);
      expect(mockLoadWorktrees).not.toHaveBeenCalled();

      // Shown again: read again.
      showWindow('a', 'w1');
      expect(mockLoadWorktrees).toHaveBeenCalledWith(KX);
    } finally {
      off();
    }
  });

  it('never holds the home, and a location on the project folder\'s host is not reached through another host\'s presence', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useAgentWindowsStore.setState({ byProject: { a: new Set(['w1']) }, locations: { a: { w1: X } } });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(mockHoldPanelLocation).not.toHaveBeenCalled();
      // Only a presence on another host is up: nothing on this computer is loaded or held through it.
      sessionStore.setState({ statuses: { a: status('disconnected'), 'a\u0000host-b': status('connected') } });
      mockLoadWorktrees.mockClear();
      showWindow('a', 'w1');
      expect(mockLoadWorktrees).not.toHaveBeenCalled();
      expect(mockHoldPanelLocation).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('a pinned location is held again after a reconnect (main released it on the disconnect)', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'pinned', hostId: 'local', root: X.root })] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(mockHoldPanelLocation).toHaveBeenCalledTimes(1);
      sessionStore.setState({ statuses: { a: status('disconnected') } });
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(mockHoldPanelLocation).toHaveBeenCalledTimes(2);
      expect(mockHoldPanelLocation).toHaveBeenLastCalledWith('a', X);
      // Every edge into connected tells main again, also one with no disconnected edge before it (a reconnect that
      // evicted the session in main reaches the renderer as connecting -> connected); main holds it once.
      sessionStore.setState({ statuses: { a: status('connecting') } });
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(mockHoldPanelLocation).toHaveBeenCalledTimes(3);
    } finally {
      off();
    }
  });

  it('a connect edge re-reads the project\'s locations even when they stayed live (another project kept them)', () => {
    projectsStore.setState({
      projects: [localProject('a', '/shared', { mode: 'pinned', hostId: 'local', root: X.root }), localProject('b', '/shared')],
    });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected') } });
      mockLoadWorktrees.mockClear();
      mockBeadsLoad.mockClear();
      // b keeps the home live while a is away; a's reconnect still reads its home and its pinned location fresh.
      sessionStore.setState({ statuses: { a: status('disconnected'), b: status('connected') } });
      expect(mockLoadWorktrees).not.toHaveBeenCalledWith(HOME);
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected') } });
      expect(mockLoadWorktrees.mock.calls.filter(([k]) => k === HOME)).toHaveLength(1);
      expect(mockLoadWorktrees.mock.calls.filter(([k]) => k === KX)).toHaveLength(1);
      expect(mockBeadsLoad).toHaveBeenCalledWith(HOME);
      // A connect edge with no disconnect before it (connecting -> connected) re-reads too; b's own status is unchanged.
      mockLoadWorktrees.mockClear();
      sessionStore.setState({ statuses: { a: status('connecting'), b: status('connected') } });
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected') } });
      expect(mockLoadWorktrees.mock.calls.filter(([k]) => k === KX)).toHaveLength(1);
      // A status change that is not a connect edge re-reads nothing that is live.
      mockLoadWorktrees.mockClear();
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected'), c: status('connecting') } });
      expect(mockLoadWorktrees).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('evicts a removed project\'s locations', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared'), localProject('b', '/other')] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected') } });
      projectsStore.setState({ projects: [localProject('b', '/other')] });
      expect(mockWorktreeEvict).toHaveBeenCalledWith(HOME);
      expect(mockWorktreeEvict).not.toHaveBeenCalledWith(keyAt('/other'));
    } finally {
      off();
    }
  });

  it('routes a watch event by the location it was watched at, once for the copies of every project holding it', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared'), localProject('b', '/shared')] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), b: status('connected') } });
      mockChangesRefresh.mockClear();
      const batch = { categories: ['working-tree'], paths: ['src/x.ts'], at: 't1', hostId: 'local', root: '/shared' };
      watchListener.current!({ ...batch, projectId: 'a' });
      watchListener.current!({ ...batch, projectId: 'b' });
      expect(mockChangesRefresh).toHaveBeenCalledTimes(1);
      expect(mockChangesRefresh).toHaveBeenCalledWith(HOME);
      // An event for a location no connected project shows reads nothing.
      watchListener.current!({ ...batch, projectId: 'a', root: '/nowhere', at: 't2' });
      expect(mockChangesRefresh).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });
});

describe('panelDataSync: a location on another host is live only through the presence there', () => {
  const HOME = keyAt('/shared');
  const FAR = { hostId: 'host-b', root: '/far' };
  const KFAR = keyAt('/far', 'host-b');
  const THERE = 'a\u0000host-b';
  const X = { hostId: 'local', root: '/elsewhere/agent' };
  const KX = keyAt('/elsewhere/agent');

  const showTab = (projectId: string, tabId: string | null): void => {
    useWorkspaceTabsStore.setState((s) => ({
      byProject: { ...s.byProject, [projectId]: { order: tabId ? [tabId] : [], active: tabId } },
    }));
  };
  const loads = (key: string): number => mockLoadWorktrees.mock.calls.filter(([k]) => k === key).length;
  const holds = (): unknown[][] => mockHoldPanelLocation.mock.calls;

  beforeEach(() => {
    useWorkspaceTabsStore.setState({ byProject: {} });
    useAgentWindowsStore.setState({ byProject: {}, locations: {} });
    useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
    useTerminalFoldersStore.setState({ byProject: {} });
    useMuxTopologyStore.setState({ byProject: {}, loadError: {} });
  });

  /** Project `a` follows its agent tab `w1`, which runs on host-b. */
  function followFar(): void {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useAgentWindowsStore.setState({ byProject: { a: new Set(['w1']) }, locations: { a: { w1: FAR } } });
    showTab('a', 'agent:w1');
  }

  it('nothing there is loaded or held until that presence is connected, whatever the project folder\'s host does', () => {
    followFar();
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(loads(HOME)).toBe(1);
      expect(loads(KFAR)).toBe(0);
      expect(holds()).toEqual([]);
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connecting') } });
      expect(loads(KFAR)).toBe(0);
      expect(holds()).toEqual([]);

      mockAgentList.mockClear();
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(loads(KFAR)).toBe(1);
      expect(mockBeadsLoad).toHaveBeenCalledWith(KFAR);
      expect(holds()).toEqual([['a', FAR]]);
      // The presence is no project: nothing of the project's own is loaded for it, and the home is not read again.
      expect(mockAgentList).not.toHaveBeenCalled();
      expect(loads(HOME)).toBe(1);
    } finally {
      off();
    }
  });

  it('that presence going down clears only its location and tears nothing of the project down; back up, it is read and held again', () => {
    followFar();
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(holds()).toEqual([['a', FAR]]);

      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('disconnected') } });
      expect(mockWorktreeClear).toHaveBeenCalledWith(KFAR);
      expect(mockChangesClear).toHaveBeenCalledWith(KFAR);
      expect(mockBeadsClear).toHaveBeenCalledWith(KFAR);
      expect(mockWorktreeClear).not.toHaveBeenCalledWith(HOME);
      expect(mockDisposeProject).not.toHaveBeenCalled();
      // Main released the hold on that presence's own edge: the renderer sends no release.
      expect(holds()).toHaveLength(1);

      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(loads(KFAR)).toBe(2);
      expect(holds()).toEqual([['a', FAR], ['a', FAR]]);

      // A failed presence is the same edge.
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('failed') } });
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(loads(KFAR)).toBe(3);
      expect(holds()).toHaveLength(3);
    } finally {
      off();
    }
  });

  it('a presence that is only on its way (connecting, reconnecting) sends no release, and its connect edge holds again', () => {
    followFar();
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('reconnecting') } });
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connecting') } });
      expect(holds()).toEqual([['a', FAR]]);
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(holds()).toEqual([['a', FAR], ['a', FAR]]);
    } finally {
      off();
    }
  });

  it('the project folder\'s host going down leaves the other host\'s location loaded and held; its return reads only the home again', () => {
    followFar();
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      mockLoadWorktrees.mockClear();

      sessionStore.setState({ statuses: { a: status('disconnected'), [THERE]: status('connected') } });
      expect(mockDisposeProject).toHaveBeenCalledWith('a'); // the project's own terminals and agent tabs
      expect(mockWorktreeClear).toHaveBeenCalledWith(HOME);
      expect(mockWorktreeClear).not.toHaveBeenCalledWith(KFAR);
      expect(mockWorktreeEvict).not.toHaveBeenCalledWith(KFAR);
      expect(holds()).toHaveLength(1);

      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(loads(HOME)).toBe(1);
      expect(loads(KFAR)).toBe(0);
      expect(holds()).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('moving to a tab on the project folder\'s host releases the hold; moving to an unreachable location releases the old one and holds nothing', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useAgentWindowsStore.setState({ byProject: { a: new Set(['w1', 'w2']) }, locations: { a: { w1: FAR, w2: X } } });
    showTab('a', 'agent:w1');
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(holds()).toEqual([['a', FAR]]);
      showTab('a', null);
      expect(holds()).toEqual([['a', FAR], ['a', null]]);
      // Still a window's location whose presence is up: its data stays for the way back.
      expect(mockWorktreeClear).not.toHaveBeenCalledWith(KFAR);
      expect(mockWorktreeEvict).not.toHaveBeenCalledWith(KFAR);

      showTab('a', 'agent:w2');
      expect(holds()).toHaveLength(3);
      expect(holds()[2]).toEqual(['a', X]);
      // The other host went down while the panels were elsewhere; then the panels move to its tab.
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('disconnected') } });
      expect(holds()).toHaveLength(3);
      mockLoadWorktrees.mockClear();
      showTab('a', 'agent:w1');
      expect(holds()).toHaveLength(4);
      expect(holds()[3]).toEqual(['a', null]); // the hold on X is released; nothing reaches /far
      expect(loads(KFAR)).toBe(0);
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(holds()[4]).toEqual(['a', FAR]);
      expect(loads(KFAR)).toBe(1);
    } finally {
      off();
    }
  });

  it('a pin on another host is loaded and held through that presence, with no tab there and with the project folder\'s host down', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'pinned', ...FAR })] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(loads(HOME)).toBe(1); // the home is loaded (the project is at it), not shown
      expect(loads(KFAR)).toBe(0);
      expect(holds()).toEqual([]);
      sessionStore.setState({ statuses: { a: status('disconnected'), [THERE]: status('connected') } });
      expect(loads(KFAR)).toBe(1);
      expect(holds()).toEqual([['a', FAR]]);
    } finally {
      off();
    }
  });

  it('a terminal tab on another host: its record\'s location is followed, and kept while the record and its presence stay', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      showTab('a', 'term:host:host-b:r1');
      expect(loads(KFAR)).toBe(0); // a tab that waits for its host: no record, the home
      useTerminalWindowsStore.getState().set('a', [terminalOn('a', 'host-b', '/far', 'r1')]);
      expect(loads(KFAR)).toBe(1);
      expect(holds()).toEqual([['a', FAR]]);

      showTab('a', null);
      expect(holds()[1]).toEqual(['a', null]);
      expect(mockWorktreeClear).not.toHaveBeenCalledWith(KFAR);
      expect(mockWorktreeEvict).not.toHaveBeenCalledWith(KFAR);
    } finally {
      off();
    }
  });

  it('a terminal window closed while its location is not shown: the data kept for it is evicted (records and kept folders both)', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useTerminalWindowsStore.getState().set('a', [terminalOn('a', 'host-b', '/far', 'r1')]);
    useTerminalFoldersStore.getState().set('a', { k1: X.root });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      // Both were shown once and are kept (a window is there); nothing is shown at them now.
      worktreeSlices.current = { [KFAR]: {}, [KX]: {} };
      expect(mockWorktreeEvict).not.toHaveBeenCalled();
      useTerminalWindowsStore.getState().set('a', []);
      expect(mockWorktreeEvict).toHaveBeenCalledWith(KFAR);
      expect(mockChangesEvict).toHaveBeenCalledWith(KFAR);
      expect(mockBeadsEvict).toHaveBeenCalledWith(KFAR);
      expect(mockWorktreeEvict).not.toHaveBeenCalledWith(KX);
      useTerminalFoldersStore.getState().set('a', {});
      expect(mockWorktreeEvict).toHaveBeenCalledWith(KX);
    } finally {
      off();
    }
  });

  it('a terminal tab on the project folder\'s host: the folder it was started in is followed through the project\'s own presence', () => {
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useMuxTopologyStore.setState({ byProject: { a: { snapshot: muxSnapshot([['w1', 'k1']]), loaded: true } } });
    showTab('a', 'term:mux:e1:w1');
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected') } });
      expect(loads(KX)).toBe(0); // no folder kept for it: the home
      useTerminalFoldersStore.getState().set('a', { k1: X.root });
      expect(loads(KX)).toBe(1);
      expect(holds()).toEqual([['a', X]]);
      sessionStore.setState({ statuses: { a: status('disconnected') } });
      expect(mockWorktreeClear).toHaveBeenCalledWith(KX);
    } finally {
      off();
    }
  });

  it('a presence already connected when the sync starts loads its location and nothing of a project', () => {
    followFar();
    sessionStore.setState({ statuses: { [THERE]: status('connected') } });
    const off = initPanelDataSync();
    try {
      expect(loads(KFAR)).toBe(1);
      expect(holds()).toEqual([['a', FAR]]);
      expect(mockAgentList).not.toHaveBeenCalled();
      expect(mockStatusWatch).not.toHaveBeenCalled();
      expect(mockReconcilePanes).not.toHaveBeenCalled();
      expect(useTerminalEpochStore.getState().epochs[THERE]).toBeUndefined();
    } finally {
      off();
    }
  });
});

describe('panelDataSync: a panel location main holds with no watch (too broad a directory)', () => {
  const FAR = { hostId: 'host-b', root: '/home/u' };
  const KFAR = keyAt('/home/u', 'host-b');
  const THERE = 'a\u0000host-b';
  const X = { hostId: 'local', root: '/elsewhere/agent' };
  const unwatched = (): Record<string, string> => usePanelWatchStore.getState().unwatched;
  const settle = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };
  const showTab = (tabId: string | null): void => {
    useWorkspaceTabsStore.setState((s) => ({
      byProject: { ...s.byProject, a: { order: tabId ? [tabId] : [], active: tabId } },
    }));
  };

  beforeEach(() => {
    usePanelWatchStore.setState({ unwatched: {} });
    useWorkspaceTabsStore.setState({ byProject: {} });
    useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
    useTerminalFoldersStore.setState({ byProject: {} });
    useMuxTopologyStore.setState({ byProject: {}, loadError: {} });
    projectsStore.setState({ projects: [localProject('a', '/shared', { mode: 'follow' })] });
    useAgentWindowsStore.setState({ byProject: { a: new Set(['w1', 'w2']) }, locations: { a: { w1: FAR, w2: X } } });
    showTab('agent:w1');
  });

  it("main's answer is recorded for the location held, and dropped when the panels move off it or its presence goes down", async () => {
    mockHoldPanelLocation.mockResolvedValue({ unwatched: true });
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      expect(unwatched()).toEqual({}); // nothing is said before main answered
      await settle();
      expect(unwatched()).toEqual({ a: KFAR });

      // The presence goes down: main released the hold, so nothing is known until it is sent again.
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('disconnected') } });
      expect(unwatched()).toEqual({});
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      await settle();
      expect(unwatched()).toEqual({ a: KFAR });

      // Back to the project folder: no panel location is held.
      showTab(null);
      expect(unwatched()).toEqual({});
      await settle();
      expect(unwatched()).toEqual({});
    } finally {
      off();
      mockHoldPanelLocation.mockResolvedValue(undefined);
    }
  });

  it('a watched location, and a main that answers nothing about it, record nothing', async () => {
    const off = initPanelDataSync();
    try {
      mockHoldPanelLocation.mockResolvedValueOnce({ unwatched: false });
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      await settle();
      expect(unwatched()).toEqual({});
      showTab('agent:w2'); // answered with nothing (the default mock)
      await settle();
      expect(unwatched()).toEqual({});
    } finally {
      off();
    }
  });

  it("an earlier hold's answer that arrives after the panels moved on is not recorded", async () => {
    let answerFar: (answer: { unwatched: boolean }) => void = () => undefined;
    mockHoldPanelLocation.mockImplementationOnce(() => new Promise((resolve) => (answerFar = resolve)));
    const off = initPanelDataSync();
    try {
      sessionStore.setState({ statuses: { a: status('connected'), [THERE]: status('connected') } });
      mockHoldPanelLocation.mockResolvedValueOnce({ unwatched: false });
      showTab('agent:w2');
      await settle();
      answerFar({ unwatched: true }); // the answer for /home/u on host-b, now that X is held
      await settle();
      expect(unwatched()).toEqual({});
    } finally {
      off();
      mockHoldPanelLocation.mockResolvedValue(undefined);
    }
  });
});

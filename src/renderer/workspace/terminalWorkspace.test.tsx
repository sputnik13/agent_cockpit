// @vitest-environment jsdom
/** The terminal panel body: unified strip over keep-mounted terminal and agent bodies. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { closeUnifiedHarnessTerminal, requestUnifiedNewTab } from './unifiedTabNav';
import { resetHarnessTerminalSupportCache, switchesIdleForTest, takeToggleNotice, twoViewsTiming } from './twoViews';
import { reportMuxActionFailure, reportMuxCreateFailure } from '../terminal/muxTabActions';
import type { TerminalTabsSource, TerminalTab } from './terminalTabsSource';
import { HARNESS_IDS, NATIVE_HARNESS_IDS, HARNESS_LABELS, type HarnessId } from '@shared/agent/types';

const h = vi.hoisted(() => ({
  ids: ['@1', '@2'] as string[],
  /** Whether the fake terminal list has been read (false: the backend never answered). */
  termRead: true,
  activeIdx: 0,
  listeners: new Set<() => void>(),
  select: vi.fn().mockResolvedValue(undefined),
  start: vi.fn(),
  termClose: vi.fn(),
  agentClose: vi.fn(),
  listSessions: vi.fn(),
  consentCheck: vi.fn(),
  consentRecord: vi.fn(),
  termCreate: vi.fn(),
  harnessSupport: vi.fn(),
  harnessInfo: vi.fn(),
  harnessResume: vi.fn(),
  /** `windows:create`: main creates the terminal and answers with it. */
  windowsCreate: vi.fn(),
  topology: vi.fn(),
  folderCheck: vi.fn(),
  startSession: vi.fn(),
  boom: null as string | null,
  mounts: { terminal: 0, agent: {} as Record<string, number> },
  /** Agents whose stand-in body shows a waiting request card. */
  requests: new Set<string>(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useSessionStore = create(() => ({
    statuses: { p1: { state: 'connected' } } as Record<string, { state: string }>,
  }));
  const useProjectsStore = create(() => ({
    activeId: 'p1' as string | null,
    projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }],
  }));
  return {
    agentCockpit: {
      provider: { listDir: vi.fn().mockResolvedValue([]) },
    agent: {
        close: h.agentClose,
        list: vi.fn(),
        start: h.start,
        startSession: h.startSession,
        startChoices: vi.fn().mockResolvedValue({ models: [], efforts: [] }),
        availability: vi.fn().mockResolvedValue({ claude: { available: true }, codex: { available: true } }),
        listSessions: h.listSessions,
        consentCheck: h.consentCheck,
        consentRecord: h.consentRecord,
        chooseDir: vi.fn(),
      },
      terminal: { harnessSupport: h.harnessSupport, harnessInfo: h.harnessInfo, harnessResume: h.harnessResume },
      windows: { create: h.windowsCreate },
      muxSessions: { topology: h.topology },
      folders: { check: h.folderCheck, recent: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue({ ok: true, folders: [], truncated: null }) },
    },
    useSessionStore,
    usePresenceStore: useSessionStore,
    useProjectsStore,
  };
});

vi.mock('./terminalTabsSource', () => ({
  WindowUnknownError: class extends Error {},
  terminalTabsSource: (projectId: string): TerminalTabsSource => ({
    backend: 'mux',
    projectId,
    get authoritative() {
      return h.termRead;
    },
    list() {
      if (h.boom) throw new Error(h.boom);
      const tabs: TerminalTab[] = h.ids.map((id, i) => {
        const key = { kind: 'terminal' as const, backend: 'mux' as const, epoch: 'e', id };
        return { key, id: `term:mux:e:${id}`, label: `T${i}`, active: i === h.activeIdx };
      });
      return { tabs, keys: tabs.map((t) => t.key), authoritative: h.termRead };
    },
    select: h.select,
    create: h.termCreate,
    rename: vi.fn().mockResolvedValue(undefined),
    close: h.termClose,
    tabIdFor: (keyId: string) => `term:mux:e:${keyId}`,
    health: () => ({ state: 'running' }),
    subscribe: (l) => {
      h.listeners.add(l);
      return () => h.listeners.delete(l);
    },
  }),
}));

vi.mock('../terminal/TerminalPanel', async () => {
  const React = await import('react');
  return {
    TerminalPanel: ({ hideTabStrip }: { hideTabStrip?: boolean }) => {
      React.useEffect(() => void h.mounts.terminal++, []);
      return <div data-testid="terminal-body" data-hide-strip={String(!!hideTabStrip)} />;
    },
  };
});

vi.mock('../agent/AgentPane', async () => {
  const React = await import('react');
  return {
    AgentPane: ({
      agentId,
      active,
      twoViews,
    }: {
      agentId: string;
      active: boolean;
      twoViews?: { onSwitch: () => void; busy: boolean; label: string };
    }) => {
      const [draft, setDraft] = React.useState('');
      React.useEffect(
        () => void (h.mounts.agent[agentId] = (h.mounts.agent[agentId] ?? 0) + 1),
        [agentId],
      );
      return (
        <>
          <textarea
            aria-label={`draft ${agentId}`}
            data-active={String(active)}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {twoViews ? (
            <button type="button" aria-label={`two views ${agentId}`} disabled={twoViews.busy} onClick={twoViews.onSwitch} />
          ) : null}
          {h.requests.has(agentId) ? <div role="group" tabIndex={-1} data-agent-request aria-label={`request ${agentId}`} /> : null}
        </>
      );
    },
  };
});

import { useSettingsStore } from '../settings';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { useHarnessStore } from '../agent/harnessStore';
import { agentSlotKey, resetAgentStoreForTest, useAgentStore } from '../agent/agentStore';
import { emptyAgentView } from '@shared/agent/fold';
import { useAttentionStore } from '../agent/attentionStore';
import type { AgentAttention } from '@shared/agent/attention';
import { useWorkspaceTabsStore, tabsStorageKey } from './workspaceTabsStore';
import { TerminalWorkspace } from './TerminalWorkspace';
import { clearUnifiedSelect, createUnifiedTerminal, cycleUnifiedTab } from './unifiedTabNav';
import { goToInboxItem } from './attentionJump';
import { useHarnessTabsStore } from './harnessTabsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useWorktreeStore } from '../worktree/worktreeStore';
import { useTerminalFoldersStore } from '../windows/terminalFoldersStore';
import { useWaitingTabsStore } from '../windows/waitingTabsStore';
import { keyAt, localProject, seedProjects } from '../testing/locationFixtures';

/** p1's home location key: its panels show it, pinned to the home. */
const K1 = keyAt('/repo');
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { useAgentPanesStore } from '../agent/agentPanesStore';
import { agentHostKey, useAgentPaneHosts } from '../agent/agentPaneHosts';
import { PanelFocusProvider } from './panelFocusContext';
import { PanelHeaderSlotProvider } from '../ui';
import type { AgentPanesReport } from '@shared/agent/panes';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

beforeEach(() => {
  // The navigation value (where p1's panels look) reads the real projects store.
  seedProjects([localProject('p1', '/repo')], 'p1');
  resetHarnessTerminalSupportCache();
  h.harnessSupport.mockReset().mockResolvedValue({ open: false, resume: false });
  h.harnessInfo.mockReset().mockResolvedValue(null);
  h.harnessResume.mockReset().mockResolvedValue(undefined);
  cleanup();
  installFakeLocalStorage();
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useHarnessStore
    .getState()
    .addTab('p1', { agentId: 'a1', title: 'Fix login', harness: 'claude', sessionId: null }, false);
  h.ids = ['@1', '@2'];
  h.termRead = true;
  h.boom = null;
  h.activeIdx = 0;
  h.mounts = { terminal: 0, agent: {} };
  h.requests.clear();
  h.select.mockReset().mockResolvedValue(undefined);
  h.start.mockReset();
  h.termClose.mockReset().mockResolvedValue(undefined);
  h.agentClose.mockReset().mockResolvedValue(undefined);
  h.listSessions.mockReset().mockResolvedValue([]);
  h.consentCheck.mockReset().mockResolvedValue({ consented: true, path: '/repo' });
  h.consentRecord.mockReset().mockResolvedValue('/repo');
  h.termCreate.mockReset().mockResolvedValue(null);
  // Main answers a create with the pane it made; unless a test says so, the daemon lists its window only later
  // (the read after the create fails).
  h.windowsCreate.mockReset().mockImplementation(async (req: { hostId: string; directory: string }) => ({
    ok: true,
    kind: 'terminal',
    hostId: req.hostId,
    scopeId: 'p1',
    directory: req.directory,
    terminalId: NEW_KEY,
  }));
  h.topology.mockReset().mockRejectedValue(new Error('not read in this test'));
  h.folderCheck.mockReset().mockImplementation(async () => ({ ok: true, git: null }));
  h.startSession.mockReset();
  resetAgentStoreForTest();
  useAttentionStore.setState({ byProject: {} });
  // Mux is the only backend: a topology or agent-pane report one test leaves would place another test's agents.
  useMuxTopologyStore.getState().resetAll();
  useAgentPanesStore.setState({ byProject: {}, pending: {} });
});

/** Give agent `a1` a live slot in the given run state, as AgentPane's view would. */
function setAgentState(state: 'idle' | 'running' | 'waiting', pending = 0): void {
  useAgentStore.setState({
    bySlot: {
      [agentSlotKey('p1', 'a1')]: {
        agentId: 'a1',
        loaded: true,
        absent: false,
        cwd: '/repo',
        harness: 'claude',
        link: 'attached',
        linkDetail: null,
        view: { ...emptyAgentView('e'), state, pending: Array(pending).fill({}) as never },
        early: [],
      },
    },
  });
}
/** The pane key main answers a create with. */
const NEW_KEY = 'k-new';
/** The home daemon's topology with the two listed windows and a third (`@3`) holding the pane main created. */
const topologyWithNew = () =>
  muxSnapshot({
    epoch: 'e',
    revision: 50,
    activeSessionId: 's',
    sessions: [
      muxSession({
        sessionId: 's',
        activeWindowId: '@3',
        windows: [
          muxWindow({ windowId: '@1', panes: [muxPane({ sessionId: 's', paneId: '%1', key: 'k1' })] }),
          muxWindow({ windowId: '@2', panes: [muxPane({ sessionId: 's', paneId: '%2', key: 'k2' })] }),
          muxWindow({ windowId: '@3', panes: [muxPane({ sessionId: 's', paneId: '%3', key: NEW_KEY })] }),
        ],
      }),
    ],
  });
/** The daemon lists the created window (tab `T2`) and shows it. */
const listNewWindow = (): void => {
  h.ids = ['@1', '@2', '@3'];
  h.activeIdx = 2;
  h.topology.mockResolvedValue(topologyWithNew());
  h.listeners.forEach((l) => l());
};
/** Main's create answers once the daemon lists the new window, as in the app. */
const createListsAtOnce = (): void => {
  h.windowsCreate.mockImplementation(async (req: { hostId: string; directory: string }) => {
    listNewWindow();
    return { ok: true, kind: 'terminal', hostId: req.hostId, scopeId: 'p1', directory: req.directory, terminalId: NEW_KEY };
  });
};
const terminalAt = (directory: string) => ({ projectId: 'p1', hostId: 'local', kind: 'terminal', directory });
/** The `+` button: a terminal here, at once. */
const newTerminal = async (): Promise<void> => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
  });
};
/** The chevron beside `+`: the other ways to open a tab. */
const openCreateMenu = async (): Promise<void> => {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'More ways to open a tab' }), { button: 0, ctrlKey: false });
  await screen.findByRole('menuitem', { name: 'New terminal' });
};
const openAgentDialog = async (): Promise<HTMLElement> => {
  await openCreateMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'New agent…' }));
  return screen.findByRole('dialog', { name: 'New agent' });
};
/** An agent tab opened with no dialog (what a refused move's "Open a new tab there" does): it asks in the tab. */
const newAgentTab = async (harness: HarnessId): Promise<void> => {
  await act(async () => {
    requestUnifiedNewTab('p1', harness);
  });
};
const closeBtn = (name: string) => screen.getByRole('button', { name: `Close tab ${name}` });

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });

describe('TerminalWorkspace', () => {
  it('hosts the backend without its own tab strip and keeps agent bodies outside it', () => {
    render(<TerminalWorkspace />);
    expect(screen.getByTestId('terminal-body').getAttribute('data-hide-strip')).toBe('true');
    expect(screen.getByLabelText('draft a1').closest('[data-terminal-shortcut-scope]')).toBeNull();
  });

  it('switches terminal <-> agent keeping both mounted, hiding the inactive body', () => {
    render(<TerminalWorkspace />);
    const termBody = screen.getByTestId('terminal-body').parentElement!;
    const agentBody = screen.getByLabelText('draft a1').parentElement!;
    expect(termBody.className).not.toContain('hidden');
    expect(agentBody.className).toContain('hidden');

    fireEvent.click(tab('Fix login'));
    expect(termBody.className).toContain('hidden');
    expect(agentBody.className).not.toContain('hidden');
    expect(screen.getByLabelText('draft a1').getAttribute('data-active')).toBe('true');

    fireEvent.click(tab('T1'));
    expect(h.select).toHaveBeenLastCalledWith('@2');
    expect(termBody.className).not.toContain('hidden');
    expect(agentBody.className).toContain('hidden');
    // Never remounted by any switch.
    expect(h.mounts.terminal).toBe(1);
    expect(h.mounts.agent.a1).toBe(1);
  });

  it('keeps an agent draft across a switch away and back', () => {
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    fireEvent.change(screen.getByLabelText('draft a1'), { target: { value: 'half typed' } });
    fireEvent.click(tab('T0'));
    fireEvent.click(tab('Fix login'));
    expect((screen.getByLabelText('draft a1') as HTMLTextAreaElement).value).toBe('half typed');
  });

  it('persists strip order, and an agent tab opened with no dialog starts in a new active tab', async () => {
    h.start.mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    expect(JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!).order).toEqual([
      'term:mux:e:@1',
      'term:mux:e:@2',
      'agent:a1',
    ]);
    await newAgentTab('claude');
    await act(async () => {});
    expect(h.consentCheck).toHaveBeenCalledWith('claude', '/repo', 'p1');
    expect(h.start).toHaveBeenCalledWith({
      projectId: 'p1',
      cwd: '/repo',
      harness: 'claude',
      title: 'Claude',
    });
    expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual([
      'a1',
      'a2',
    ]);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a2');
  });

  it('closes an idle agent tab at once, without a prompt', async () => {
    setAgentState('idle');
    render(<TerminalWorkspace />);
    await act(async () => {
      fireEvent.click(closeBtn('Fix login'));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
    expect(useHarnessStore.getState().byProject.p1!.tabs).toEqual([]);
  });

  it.each([
    ['a running turn', 'running', 0],
    ['a pending approval', 'waiting', 1],
  ] as const)('asks before closing an agent tab with %s, and Keep ends nothing', async (_n, state, pending) => {
    setAgentState(state, pending);
    render(<TerminalWorkspace />);
    fireEvent.click(closeBtn('Fix login'));
    expect(await screen.findByText(/ends this agent session/)).toBeInTheDocument();
    expect(h.agentClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(h.agentClose).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: /Fix login/ })).toBeInTheDocument();

    fireEvent.click(closeBtn('Fix login'));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'End session and close tab' }));
    });
    expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
    expect(useHarnessStore.getState().byProject.p1!.tabs).toEqual([]);
  });

  describe('primary+W in an agent tab', () => {
    // jsdom's navigator.platform is not a Mac: the primary key is Ctrl.
    const closeKey = (target: Element, over: Partial<KeyboardEventInit> = {}): boolean =>
      fireEvent.keyDown(target, { key: 'w', ctrlKey: true, ...over });

    it('closes the active, idle agent tab at once, through the strip close', async () => {
      setAgentState('idle');
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      let notPrevented = true;
      await act(async () => {
        notPrevented = closeKey(screen.getByLabelText('draft a1'));
      });
      expect(notPrevented).toBe(false);
      expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
      expect(useHarnessStore.getState().byProject.p1!.tabs).toEqual([]);
    });

    it('leaves a key an inner handler already took, and stops the one it takes', async () => {
      setAgentState('idle');
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      const draft = screen.getByLabelText('draft a1');
      const outer = vi.fn();
      document.addEventListener('keydown', outer);
      try {
        const take = (e: Event) => e.preventDefault();
        draft.addEventListener('keydown', take);
        await act(async () => {
          closeKey(draft);
        });
        expect(h.agentClose).not.toHaveBeenCalled();
        draft.removeEventListener('keydown', take);
        outer.mockClear();
        await act(async () => {
          closeKey(draft);
        });
        expect(h.agentClose).toHaveBeenCalledTimes(1);
        // Taken here: nothing past the workspace hears it.
        expect(outer).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', outer);
      }
    });

    it('asks first while a turn runs, as the strip close does', async () => {
      setAgentState('running');
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      closeKey(screen.getByLabelText('draft a1'));
      expect(await screen.findByText(/ends this agent session/)).toBeInTheDocument();
      expect(h.agentClose).not.toHaveBeenCalled();
    });

    it.each([
      ['with Shift', { shiftKey: true }],
      ['with Alt', { altKey: true }],
      ['with both primary keys', { metaKey: true }],
      ['held', { repeat: true }],
      ['another letter', { key: 'q' }],
      ['during IME composition', { isComposing: true }],
    ] as const)('does nothing %s', async (_n, over) => {
      setAgentState('idle');
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      await act(async () => {
        closeKey(screen.getByLabelText('draft a1'), over);
      });
      expect(h.agentClose).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it("in another agent tab's hidden body closes neither tab", async () => {
      setAgentState('idle');
      useHarnessStore.getState().addTab('p1', { agentId: 'a2', title: 'Second', harness: 'claude', sessionId: null }, false);
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Second'));
      await act(async () => {
        closeKey(screen.getByLabelText('draft a1'));
      });
      expect(h.agentClose).not.toHaveBeenCalled();
      expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1', 'a2']);
    });

    it('does nothing outside the active agent body (a terminal tab, an inactive agent body)', async () => {
      setAgentState('idle');
      render(<TerminalWorkspace />);
      // The terminal tab is active: the agent body is mounted but hidden.
      await act(async () => {
        closeKey(screen.getByLabelText('draft a1'));
        closeKey(screen.getByTestId('terminal-body'));
      });
      expect(h.agentClose).not.toHaveBeenCalled();
      expect(h.termClose).not.toHaveBeenCalled();
    });
  });

  it('offers New agent… in the create menu for a remote project (its host runs them)', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', connection: { kind: 'remote', host: 'h', remotePath: '/r' } }] as never,
    });
    try {
      render(<TerminalWorkspace />);
      await openCreateMenu();
      expect(screen.getByRole('menuitem', { name: 'New agent…' })).not.toHaveAttribute('data-disabled');
      expect(screen.getByRole('menuitem', { name: 'New terminal' })).not.toHaveAttribute('data-disabled');
    } finally {
      useProjectsStore.setState({
        projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never,
      });
    }
  });

  it('keeps the terminal backend mounted across a project switch and shows only the active project agents', async () => {
    useProjectsStore.setState({
      projects: [
        { id: 'p1', connection: { kind: 'local', rootPath: '/repo' } },
        { id: 'p2', connection: { kind: 'local', rootPath: '/repo2' } },
      ] as never,
    });
    useHarnessStore.getState().addTab('p2', { agentId: 'b1', title: 'Other', harness: 'codex', sessionId: null }, false);
    render(<TerminalWorkspace />);
    const body = screen.getByTestId('terminal-body');
    expect(screen.getByLabelText('draft a1')).toBeInTheDocument();
    await act(async () => useProjectsStore.setState({ activeId: 'p2' }));
    expect(screen.getByTestId('terminal-body')).toBe(body);
    expect(h.mounts.terminal).toBe(1);
    expect(screen.queryByLabelText('draft a1')).toBeNull();
    expect(screen.getByLabelText('draft b1')).toBeInTheDocument();
    await act(async () => useProjectsStore.setState({ activeId: 'p1' }));
  });

  it('closes a terminal tab at once, with no Force close consent', async () => {
    render(<TerminalWorkspace />);
    await act(async () => {
      fireEvent.click(closeBtn('T1'));
    });
    expect(screen.queryByText(/^Force close “.*”\?$/)).toBeNull();
  });

  it('New agent… opens the one dialog, and Start starts the chosen session in a new active tab', async () => {
    h.startSession.mockResolvedValue({ agentId: 'a2' });
    render(<TerminalWorkspace />);
    const dialog = await openAgentDialog();
    const start = within(dialog).getByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).toBeEnabled());
    await act(async () => {
      fireEvent.click(start);
    });
    // The start names its project, the host and the folder; nothing else was chosen, so nothing else is named.
    expect(h.startSession).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', cwd: '/repo', harness: 'claude', title: 'Claude' });
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a2');
    // The dialog started it: no pending tab asked anything and nothing went through the tab's own start.
    expect(h.start).not.toHaveBeenCalled();
  });

  it('Esc in the New agent dialog cancels: nothing starts and no tab opens', async () => {
    render(<TerminalWorkspace />);
    const dialog = await openAgentDialog();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New agent' })).toBeNull());
    expect(h.startSession).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1']);
  });

  it('Show in the dialog activates the tab that holds a listed session', async () => {
    useHarnessStore.setState({
      byProject: {
        p1: {
          active: null,
          tabs: [{ agentId: 'a1', title: 'Fix login', harness: 'claude', sessionId: 'sess-1' }],
        } as never,
      },
    });
    h.listSessions.mockResolvedValue([{ id: 'sess-1', title: 'Fix login', updatedAt: Date.now() - 3_600_000 }]);
    render(<TerminalWorkspace />);
    await openAgentDialog();
    const show = await screen.findByRole('button', { name: 'Show' });
    fireEvent.click(show);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
    expect(h.startSession).not.toHaveBeenCalled();
  });
});

describe('TerminalWorkspace keyboard navigation and accessibility', () => {
  const nav = (el: Element, code: 'BracketLeft' | 'BracketRight') =>
    fireEvent.keyDown(el, { code, key: code === 'BracketLeft' ? '{' : '}', ctrlKey: true, shiftKey: true });

  it('cycles the unified order from inside an agent body, wrapping, and focuses the target body', async () => {
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login')); // strip order: T0, T1, Fix login
    const draft = screen.getByLabelText('draft a1');
    nav(draft, 'BracketRight'); // wraps to T0
    expect(h.select).toHaveBeenLastCalledWith('@1');
    nav(draft, 'BracketLeft'); // back to the agent (from T0, previous wraps to Fix login)
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
    await waitFor(() => expect(draft).toHaveFocus());
    nav(draft, 'BracketLeft'); // agent -> T1
    expect(h.select).toHaveBeenLastCalledWith('@2');
  });

  it('visits agent tabs between terminal tabs and focuses the terminal on arrival', async () => {
    render(<TerminalWorkspace />);
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    // The backend follows a select, as a real one does.
    h.select.mockImplementation(async (id: string) => {
      h.activeIdx = h.ids.indexOf(id);
      h.listeners.forEach((l) => l());
    });
    await act(async () => {
      fireEvent.click(tab('T1'));
    });
    nav(tab('T1'), 'BracketRight'); // T1 -> Fix login
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
    await waitFor(() => expect(screen.getByLabelText('draft a1')).toHaveFocus());
    nav(screen.getByLabelText('draft a1'), 'BracketRight'); // -> T0
    await waitFor(() => expect(focused).toHaveBeenCalled());
    window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
  });

  it('a jump to a window that needs the user focuses its waiting request card, a plain switch the composer (T24)', async () => {
    h.requests.add('a1');
    render(<TerminalWorkspace />);
    expect(tab('T0')).toHaveAttribute('aria-selected', 'true');
    act(() => goToInboxItem({ kind: 'need', projectId: 'p1', agentId: 'a1', name: null, harness: 'claude' }));
    await waitFor(() => expect(screen.getByLabelText('request a1')).toHaveFocus());
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
    // Without a jump the same switch lands in the composer.
    fireEvent.click(tab('T0'));
    fireEvent.click(tab('Fix login'));
    await waitFor(() => expect(screen.getByLabelText('draft a1')).toHaveFocus());
  });

  it('a jump that was never delivered leaves nothing armed: a later click on the tab focuses the composer (T24)', async () => {
    h.requests.add('a1');
    // The workspace is not mounted: the jump is held, then dropped (the project's activation failed).
    act(() => goToInboxItem({ kind: 'need', projectId: 'p1', agentId: 'a1', name: null, harness: 'claude' }));
    clearUnifiedSelect('p1');
    render(<TerminalWorkspace />);
    // Nothing is delivered on mount: the request card is not focused by a jump that was dropped.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByLabelText('request a1')).not.toHaveFocus();
    fireEvent.click(tab('Fix login'));
    await waitFor(() => expect(screen.getByLabelText('draft a1')).toHaveFocus());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByLabelText('draft a1')).toHaveFocus();
  });

  it('keeps the rename input focused when a double-click queued a body focus (live bug)', async () => {
    render(<TerminalWorkspace />);
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    const t = tab('T1');
    fireEvent.click(t);
    fireEvent.click(t);
    fireEvent.doubleClick(t);
    const input = screen.getByLabelText('Rename T1');
    await waitFor(() => expect(input).toHaveFocus());
    focused.mockClear();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(focused).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Rename T1')).toHaveFocus();
    window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
  });

  it('leaves the keys to the backend inside the terminal shortcut scope', () => {
    render(<TerminalWorkspace />);
    const scope = document.createElement('div');
    scope.setAttribute('data-terminal-shortcut-scope', '');
    screen.getByTestId('terminal-body').appendChild(scope);
    h.select.mockClear();
    nav(scope, 'BracketRight');
    expect(h.select).not.toHaveBeenCalled();
  });

  it('exposes the cycle to the backend handlers through the registry', () => {
    const { unmount } = render(<TerminalWorkspace />);
    expect(cycleUnifiedTab('p1', 1)).toBe(true);
    expect(h.select).toHaveBeenLastCalledWith('@2');
    unmount();
    expect(cycleUnifiedTab('p1', 1)).toBe(false);
  });

  it('wires each tab to a tabpanel body', () => {
    render(<TerminalWorkspace />);
    const panels = screen.getAllByRole('tabpanel', { hidden: true });
    expect(panels.map((p) => p.id).sort()).toEqual(['ut-panel-agent-a1', 'ut-panel-terminal']);
    const agentPanel = panels.find((p) => p.id === 'ut-panel-agent-a1')!;
    expect(agentPanel.getAttribute('aria-labelledby')).toBe(tab('Fix login').id);
    for (const t of screen.getAllByRole('tab')) {
      expect(document.getElementById(t.getAttribute('aria-controls')!)).not.toBeNull();
    }
  });
});

// docs/design/ui-ux-revamp.md, packages 6 and 14: in the panel host the strip renders in the group header, outside
// the workspace's root element; its keys still count as the workspace's.
describe('TerminalWorkspace strip in the group header', () => {
  const nav = (el: Element, code: 'BracketLeft' | 'BracketRight') =>
    fireEvent.keyDown(el, { code, key: code === 'BracketLeft' ? '{' : '}', ctrlKey: true, shiftKey: true });

  it('renders the strip into the header slot and still cycles tabs from a strip tab', async () => {
    const slot = document.createElement('div');
    document.body.append(slot);
    try {
      const { container } = render(
        <PanelHeaderSlotProvider value={slot}>
          <TerminalWorkspace />
        </PanelHeaderSlotProvider>,
      );
      expect(slot).toContainElement(screen.getByRole('tablist'));
      expect(container).not.toContainElement(screen.getByRole('tablist'));
      await act(async () => {
        fireEvent.click(tab('T1'));
      });
      nav(tab('T1'), 'BracketRight'); // T1 -> Fix login
      expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
    } finally {
      slot.remove();
    }
  });
});

describe('TerminalWorkspace launch and consent (UT4, UT5, UT16, UT17)', () => {
  /** `New terminal`: the `+` button. `New <harness> session`: an agent tab opened with no dialog. */
  const plus = async (item: string): Promise<void> => {
    if (item === 'New terminal') return newTerminal();
    await newAgentTab(HARNESS_IDS.find((id) => item === `New ${HARNESS_LABELS[id]} session`)!);
  };
  const unconsented = (): void =>
    void h.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
  const pendingTabs = () => useHarnessStore.getState().byProject.p1!.tabs.filter((t) => t.pending);

  it('opens the tab at once and asks "Start this session?" without starting a host (UT5)', async () => {
    unconsented();
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    expect(pendingTabs()).toHaveLength(1);
    expect(await screen.findByText('Start this session?')).toBeInTheDocument();
    expect(document.querySelector('[data-pending-agent-dir]')).toHaveTextContent('/repo');
    expect(document.querySelector('[data-consent-disclosure]')).not.toBeNull();
    expect(h.consentRecord).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
    // The new tab is the selected one and an unconsented tab has no AgentPane (no slot, no attach).
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toMatch(/^agent:pending-/);
  });

  it('Cancel closes the tab with no host to end (UT5)', async () => {
    unconsented();
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(pendingTabs()).toHaveLength(0);
    expect(h.start).not.toHaveBeenCalled();
    expect(h.agentClose).not.toHaveBeenCalled();
    expect(screen.queryByText('Start this session?')).toBeNull();
  });

  it('closing the pending tab with its x ends nothing either', async () => {
    unconsented();
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    await screen.findByText('Start this session?');
    await act(async () => {
      fireEvent.click(closeBtn('Claude'));
    });
    expect(pendingTabs()).toHaveLength(0);
    expect(h.agentClose).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('Start records consent, then starts the host and keeps the tab in place (UT5)', async () => {
    unconsented();
    const order: string[] = [];
    h.consentRecord.mockImplementation(async () => void order.push('record'));
    h.start.mockImplementation(async () => {
      order.push('start');
      return 'a2';
    });
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    });
    expect(order).toEqual(['record', 'start']);
    expect(h.consentRecord).toHaveBeenCalledWith('claude', '/repo', 'p1');
    expect(h.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'claude', title: 'Claude' });
    expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1', 'a2']);
    expect(pendingTabs()).toHaveLength(0);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a2');
    // Same strip position as the pending tab had (last), not re-appended by the swap.
    expect(useWorkspaceTabsStore.getState().byProject.p1!.order.slice(-1)).toEqual(['agent:a2']);
    expect(screen.getByLabelText('draft a2')).toBeInTheDocument();
  });

  it('the swap keeps the pending tab\'s place when it is NOT last, and the host replaces it in the order', async () => {
    unconsented();
    h.start.mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    await screen.findByText('Start this session?');
    const pendingKey = useWorkspaceTabsStore.getState().byProject.p1!.order.find((k) => k.startsWith('agent:pending-'))!;
    act(() => useWorkspaceTabsStore.getState().move('p1', pendingKey, 1));
    const before = useWorkspaceTabsStore.getState().byProject.p1!.order;
    expect(before.indexOf(pendingKey)).toBe(1);
    expect(before.at(-1)).not.toBe(pendingKey);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    });
    const after = useWorkspaceTabsStore.getState().byProject.p1!.order;
    expect(after).toEqual(before.map((k) => (k === pendingKey ? 'agent:a2' : k)));
    expect(after.indexOf('agent:a2')).toBe(1);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a2');
  });

  it('a pending tab never mounts an AgentPane or opens an agent slot (no attach) until its host exists', async () => {
    unconsented();
    h.start.mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    await screen.findByText('Start this session?');
    const pendingId = useHarnessStore.getState().byProject.p1!.tabs.find((t) => t.pending)!.agentId;
    expect(Object.keys(h.mounts.agent).filter((id) => id.startsWith('pending-'))).toEqual([]);
    expect(useAgentStore.getState().bySlot[agentSlotKey('p1', pendingId)]).toBeUndefined();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    });
    expect(h.mounts.agent['a2']).toBe(1);
    expect(Object.keys(h.mounts.agent).filter((id) => id.startsWith('pending-'))).toEqual([]);
  });

  it('puts keyboard focus on the Start button of an unconsented new agent tab', async () => {
    unconsented();
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    const start = await screen.findByRole('button', { name: 'Start' });
    await waitFor(() => expect(start).toHaveFocus());
  });

  it('+ opens a terminal at once (main creates it) and it takes the keyboard once its tab shows', async () => {
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    try {
      createListsAtOnce();
      render(<TerminalWorkspace />);
      await plus('New terminal');
      // One request to main, with the active tab's host and folder; no panel creates anything, no dialog opens.
      expect(h.windowsCreate).toHaveBeenCalledTimes(1);
      expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo'));
      expect(h.termCreate).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() => expect(tab('T2')).toHaveAttribute('aria-selected', 'true'));
      await waitFor(() => expect(focused).toHaveBeenCalled());
    } finally {
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  it('a create main refuses is said in the workspace, and nothing is selected or focused', async () => {
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    try {
      h.windowsCreate.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'There is no folder /repo on This computer.' });
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      await plus('New terminal');
      expect(await screen.findByRole('alert')).toHaveTextContent('There is no folder /repo on This computer.');
      expect(tab('Fix login')).toHaveAttribute('aria-selected', 'true');
      expect(focused).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  it('an adapter that cannot list its tabs shows an error and leaves the agent tabs working (UT17)', () => {
    h.boom = 'mux list failed';
    render(<TerminalWorkspace />);
    expect(screen.getByText(/could not be read \(mux list failed\)/)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Fix login/ })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
  });

  it('a new terminal started from an agent tab leaves the agent tab and is focused once ITS tab is shown (UT12)', async () => {
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    try {
      createListsAtOnce();
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login')); // an agent tab is showing: the terminal body is hidden
      expect(screen.getByTestId('terminal-body').parentElement!.className).toContain('hidden');
      await plus('New terminal');
      await waitFor(() => expect(tab('T2')).toHaveAttribute('aria-selected', 'true'));
      // The new tab is the shown one: focus goes into a visible body.
      await waitFor(() => expect(focused).toHaveBeenCalled());
      expect(screen.getByTestId('terminal-body').parentElement!.className).not.toContain('hidden');
    } finally {
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  it('a created terminal the daemon lists only later is still shown and focused when a listing names it', async () => {
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    try {
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      await plus('New terminal'); // main answered; the read after the create failed
      expect(h.windowsCreate).toHaveBeenCalledTimes(1);
      expect(tab('Fix login')).toHaveAttribute('aria-selected', 'true');
      expect(focused).not.toHaveBeenCalled();
      act(() => {
        listNewWindow();
        useMuxTopologyStore.getState().commit('p1', topologyWithNew());
      });
      await waitFor(() => expect(tab('T2')).toHaveAttribute('aria-selected', 'true'));
      await waitFor(() => expect(focused).toHaveBeenCalled());
    } finally {
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  it('a created terminal that was never listed does not leave focus armed for a later unrelated terminal tab', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    try {
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      await plus('New terminal'); // no listing ever names the pane main created
      await act(async () => {
        vi.advanceTimersByTime(7000); // the wait lapses
      });
      focused.mockClear();
      act(() => {
        h.ids = ['@1', '@2', '@3']; // an unrelated window (made from inside the terminal) now appears
        h.activeIdx = 2;
        h.listeners.forEach((l) => l());
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80)); // real frames pass while the clock auto-advances
      });
      // The lapsed wait neither selects the unrelated tab nor asks for focus.
      expect(tab('Fix login')).toHaveAttribute('aria-selected', 'true');
      expect(focused).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  /**
   * Frames run only when the test says so, so a focus request queued before the user moved and one queued after are
   * told apart whatever else ran before this test (REL-015: these tests once passed or failed by frame timing).
   */
  const holdFrames = () => {
    const queued: FrameRequestCallback[] = [];
    const spy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queued.push(cb);
      return queued.length;
    });
    const flush = (): void => {
      act(() => {
        for (let n = 0; n < 10 && queued.length > 0; n++) for (const cb of queued.splice(0)) cb(0);
      });
    };
    return { queued, flush, restore: () => spy.mockRestore() };
  };

  it('a new terminal answered after the user moved to another panel is shown but takes no focus', async () => {
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    const frames = holdFrames();
    try {
      let answer!: () => void;
      h.windowsCreate.mockImplementation(
        (req: { hostId: string; directory: string }) =>
          new Promise((resolve) => {
            answer = () => {
              listNewWindow();
              resolve({ ok: true, kind: 'terminal', hostId: req.hostId, scopeId: 'p1', directory: req.directory, terminalId: NEW_KEY });
            };
          }),
      );
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      frames.flush();
      await plus('New terminal');
      outside.focus(); // another panel takes focus while main creates the terminal
      await act(async () => answer());
      await waitFor(() => expect(tab('T2')).toHaveAttribute('aria-selected', 'true'));
      frames.flush();
      expect(focused).not.toHaveBeenCalled();
      expect(outside).toHaveFocus();
    } finally {
      frames.restore();
      outside.remove();
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  it('a new terminal tab that shows does not take focus the user moved elsewhere before its frame ran', async () => {
    const focused = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focused);
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    const frames = holdFrames();
    try {
      createListsAtOnce();
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      frames.flush();
      focused.mockClear();
      await plus('New terminal');
      await waitFor(() => expect(tab('T2')).toHaveAttribute('aria-selected', 'true'));
      // The tab showed while focus was free: its focus is queued for the next frame. The user moves first.
      expect(frames.queued.length).toBeGreaterThan(0);
      outside.focus();
      frames.flush();
      expect(focused).not.toHaveBeenCalled();
      expect(outside).toHaveFocus();
    } finally {
      frames.restore();
      outside.remove();
      window.removeEventListener(FOCUS_TERMINAL_EVENT, focused);
    }
  });

  it('a consented directory starts immediately with no disclosure (UT4)', async () => {
    h.start.mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    await plus('New Codex session');
    await waitFor(() => expect(h.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'codex', title: 'Codex' }));
    expect(h.consentRecord).not.toHaveBeenCalled();
    expect(screen.queryByText('Start this session?')).toBeNull();
    await waitFor(() => expect(pendingTabs()).toHaveLength(0));
  });

  it('a tab closed while its host is starting does not leave an unseen session behind', async () => {
    let resolveStart: (id: string) => void = () => {};
    h.start.mockReturnValue(new Promise<string>((r) => (resolveStart = r)));
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    await waitFor(() => expect(h.start).toHaveBeenCalled());
    await act(async () => {
      fireEvent.click(closeBtn('Claude'));
    });
    await act(async () => resolveStart('a9'));
    expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a9' });
    expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1']);
  });

  it('a start failure keeps the tab with the reason, and Try again asks the record again', async () => {
    h.start.mockRejectedValueOnce(new Error('spawn failed')).mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    await plus('New Claude session');
    expect(await screen.findByRole('alert')).toHaveTextContent('spawn failed');
    h.consentCheck.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    });
    expect(h.consentCheck).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1', 'a2']));
  });

  it('takes the active agent tab\'s directory, and a directory outside the project is asked like any other (UT16)', async () => {
    setAgentState('idle'); // slot cwd '/repo'
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/elsewhere/lib' } },
    }));
    h.consentCheck.mockImplementation(async (_h: string, dir: string) => ({ consented: dir === '/repo', path: dir }));
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await plus('New Codex session');
    expect(h.consentCheck).toHaveBeenCalledWith('codex', '/elsewhere/lib', 'p1');
    expect(await screen.findByText('Start this session?')).toBeInTheDocument();
    expect(document.querySelector('[data-pending-agent-dir]')).toHaveTextContent('/elsewhere/lib');
    expect(h.start).not.toHaveBeenCalled();
  });

  it('a new terminal opens in the active tab’s folder: the one a terminal was started in, else the project folder, then the active worktree (UT16, D2)', async () => {
    render(<TerminalWorkspace />);
    await plus('New terminal');
    expect(h.windowsCreate).toHaveBeenLastCalledWith(terminalAt('/repo'));
    act(() => useWorktreeStore.setState({ byLocation: { [K1]: { worktrees: [], activeWorktree: '/repo-wt/feature' } } as never }));
    try {
      await plus('New terminal');
      expect(h.windowsCreate).toHaveBeenLastCalledWith(terminalAt('/repo-wt/feature'));
      // The shown terminal tab (T0, window @1) was started in a folder main kept: that folder wins.
      act(() => {
        useMuxTopologyStore.getState().commit('p1', topologyWithNew());
        useTerminalFoldersStore.getState().set('p1', { k1: '/repo/tools' });
      });
      await plus('New terminal');
      expect(h.windowsCreate).toHaveBeenLastCalledWith(terminalAt('/repo/tools'));
    } finally {
      useWorktreeStore.setState({ byLocation: {} });
      useTerminalFoldersStore.setState({ byProject: {} });
    }
  });

  it('from an agent tab a new terminal opens in that agent’s folder', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/elsewhere/lib' } },
    }));
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await plus('New terminal');
    expect(h.windowsCreate).toHaveBeenLastCalledWith(terminalAt('/elsewhere/lib'));
  });

  it('enables New agent… for a remote project and gives a new terminal its path', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', connection: { kind: 'remote', host: 'h', remotePath: '/srv/r' } }] as never,
    });
    try {
      render(<TerminalWorkspace />);
      await plus('New terminal');
      expect(h.windowsCreate).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: 'p1', kind: 'terminal', directory: '/srv/r' }));
      await openCreateMenu();
      expect(screen.getByRole('menuitem', { name: 'New agent…' })).not.toHaveAttribute('data-disabled');
      expect(screen.getByRole('menuitem', { name: 'New terminal in another folder…' })).toBeInTheDocument();
    } finally {
      useProjectsStore.setState({
        projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never,
      });
    }
  });

  it('showing an agent tab selects the worktree of its directory when following the cwd', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/repo-wt/feature/src' } },
    }));
    useWorktreeStore.setState({
      byLocation: {
        [K1]: { worktrees: [{ path: '/repo' }, { path: '/repo-wt/feature' }], activeWorktree: '/repo' },
      } as never,
    });
    try {
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      expect(useWorktreeStore.getState().byLocation[K1]?.activeWorktree).toBe('/repo');
      useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: true } }));
      await waitFor(() => expect(useWorktreeStore.getState().byLocation[K1]?.activeWorktree).toBe('/repo-wt/feature'));
    } finally {
      useWorktreeStore.setState({ byLocation: {} });
    }
  });

  it('showing an agent tab in a directory no worktree contains leaves the selection alone (that directory is another location, followed by the panel location, never an ad-hoc selection)', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/elsewhere/scratch' } },
    }));
    useWorktreeStore.setState({
      byLocation: { [K1]: { worktrees: [{ path: '/repo' }, { path: '/repo-wt/feature' }], activeWorktree: '/repo' } } as never,
    });
    useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: true } }));
    try {
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      await act(async () => {});
      expect(useWorktreeStore.getState().byLocation[K1]).toMatchObject({ activeWorktree: '/repo' });
      expect(Object.keys(useWorktreeStore.getState().byLocation)).toEqual([K1]);
    } finally {
      useWorktreeStore.setState({ byLocation: {} });
      useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: false } }));
    }
  });

  it('a directory inside a listed worktree still selects that worktree, not an ad-hoc base', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/repo-wt/feature/deep/dir' } },
    }));
    useWorktreeStore.setState({
      byLocation: { [K1]: { worktrees: [{ path: '/repo' }, { path: '/repo-wt/feature' }], activeWorktree: '/repo' } } as never,
    });
    useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: true } }));
    try {
      render(<TerminalWorkspace />);
      fireEvent.click(tab('Fix login'));
      await waitFor(() => expect(useWorktreeStore.getState().byLocation[K1]).toMatchObject({ activeWorktree: '/repo-wt/feature' }));
    } finally {
      useWorktreeStore.setState({ byLocation: {} });
      useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: false } }));
    }
  });

  it('the New agent dialog opens on the launching tab\'s folder', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/repo/sub' } },
    }));
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await openAgentDialog();
    await waitFor(() => expect((document.getElementById('agent-dir') as HTMLInputElement).value).toBe('/repo/sub'));
  });
});

describe('TerminalWorkspace shortcuts (UT12)', () => {
  const key = (el: Element, init: KeyboardEventInit): boolean =>
    fireEvent.keyDown(el, { code: 'KeyT', key: 't', ...init });

  it('lists the shortcuts in the create menu without changing the item names', async () => {
    render(<TerminalWorkspace />);
    expect(screen.getByRole('button', { name: 'New terminal' })).toHaveAttribute('aria-keyshortcuts', 'Control+T');
    await openCreateMenu();
    const t = screen.getByRole('menuitem', { name: 'New terminal' });
    expect(t).toHaveTextContent('Ctrl+T');
    expect(t).toHaveAttribute('aria-keyshortcuts', 'Control+T');
    const a = screen.getByRole('menuitem', { name: 'New agent…' });
    expect(a).toHaveTextContent('Ctrl+Shift+T');
    expect(a).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+T');
  });

  it('primary+T opens a terminal at once from an agent body, in that tab’s folder', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/repo/sub' } },
    }));
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await act(async () => {
      key(screen.getByLabelText('draft a1'), { ctrlKey: true });
    });
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo/sub'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('primary+Shift+T opens the New agent dialog on the tab’s folder; nothing starts before Start', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/repo/sub' } },
    }));
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await act(async () => {
      key(screen.getByLabelText('draft a1'), { ctrlKey: true, shiftKey: true });
    });
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
    expect((document.getElementById('agent-dir') as HTMLInputElement).value).toBe('/repo/sub');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.startSession).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1']);
  });

  it('the chords of older builds create nothing: no chord per harness (primary+Shift+X) and no New window chord (primary+Shift+O)', async () => {
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText('draft a1'), { code: 'KeyX', key: 'x', ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(screen.getByLabelText('draft a1'), { code: 'KeyO', key: 'o', ctrlKey: true, shiftKey: true });
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.start).not.toHaveBeenCalled();
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toEqual(['a1']);
  });

  it('with the New agent dialog open, neither chord creates anything behind it', async () => {
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    await act(async () => {
      key(screen.getByLabelText('draft a1'), { ctrlKey: true, shiftKey: true });
    });
    await screen.findByRole('dialog', { name: 'New agent' });
    await act(async () => {
      key(screen.getByLabelText('draft a1'), { ctrlKey: true });
      key(screen.getByLabelText('draft a1'), { ctrlKey: true, shiftKey: true });
    });
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('leaves primary+T to the shell inside the terminal scope, where a backend handler owns it', async () => {
    render(<TerminalWorkspace />);
    const scope = document.createElement('div');
    scope.setAttribute('data-terminal-shortcut-scope', '');
    screen.getByTestId('terminal-body').appendChild(scope);
    const notPrevented = key(scope, { ctrlKey: true });
    expect(notPrevented).toBe(true);
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(h.termCreate).not.toHaveBeenCalled();
    // The new-agent key still works there.
    key(scope, { ctrlKey: true, shiftKey: true });
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
  });

  it('ignores the keys when other modifiers are held', () => {
    render(<TerminalWorkspace />);
    key(screen.getByLabelText('draft a1'), { ctrlKey: true, altKey: true });
    key(screen.getByLabelText('draft a1'), { metaKey: true });
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(h.termCreate).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the backend\'s new-tab shortcut is delegated here, so it opens in the active tab’s folder through main', async () => {
    render(<TerminalWorkspace />);
    expect(createUnifiedTerminal('p1')).toBe(true);
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo')));
    expect(h.termCreate).not.toHaveBeenCalled();
  });
});

describe('TerminalWorkspace create chords wherever the window has the keyboard (T-CH12)', () => {
  const key = (el: Element, init: KeyboardEventInit): boolean => fireEvent.keyDown(el, { code: 'KeyT', key: 't', ...init });
  const terminalKey = { ctrlKey: true };
  const agentKey = { ctrlKey: true, shiftKey: true };
  const added: Element[] = [];
  /** An element of the window outside the workspace (another panel, the All projects area, a portaled menu). */
  const outside = (html: string): HTMLElement => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const el = holder.firstElementChild as HTMLElement;
    document.body.appendChild(el);
    added.push(el);
    return el;
  };
  afterEach(() => {
    for (const el of added.splice(0)) el.remove();
    useWaitingTabsStore.setState({ byProject: {} });
  });
  const noTabs = (): void => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
  };
  /** Focus nothing: what the page has once the last tab closed or a dialog gave the keyboard back to nothing. */
  const focusNothing = (): HTMLElement => {
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    return document.body;
  };
  const press = async (el: Element, init: KeyboardEventInit): Promise<boolean> => {
    let notPrevented = true;
    await act(async () => {
      notPrevented = key(el, init);
    });
    return notPrevented;
  };
  const nothingCreated = (): void => {
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(h.termCreate).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'New agent' })).toBeNull();
  };
  /** The panel host's focusable root (`panels.tsx`): a click on a part of the panel that takes no focus lands here. */
  const renderInPanelHost = (): HTMLElement => {
    render(
      <div tabIndex={-1} data-panel-id="terminal" data-testid="panel-host">
        <TerminalWorkspace />
      </div>,
    );
    return screen.getByTestId('panel-host');
  };

  it('with no tab open and nothing focused (the last tab closed), primary+T opens a terminal in the project folder', async () => {
    noTabs();
    render(<TerminalWorkspace />);
    await screen.findByText('No tabs yet');
    expect(await press(focusNothing(), terminalKey)).toBe(false);
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo'));
  });

  it('with no tab open and nothing focused, primary+Shift+T opens the New agent dialog', async () => {
    noTabs();
    render(<TerminalWorkspace />);
    await screen.findByText('No tabs yet');
    expect(await press(focusNothing(), agentKey)).toBe(false);
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
    expect(h.windowsCreate).not.toHaveBeenCalled();
  });

  it('with tabs open and nothing focused, both chords act', async () => {
    render(<TerminalWorkspace />);
    await press(focusNothing(), terminalKey);
    expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo'));
    await press(focusNothing(), agentKey);
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
  });

  it('from the panel host root (a click on the empty strip’s text focuses it), primary+T opens a terminal', async () => {
    noTabs();
    const host = renderInPanelHost();
    await screen.findByText('No tabs yet');
    host.focus();
    expect(document.activeElement).toBe(host);
    expect(await press(host, terminalKey)).toBe(false);
    expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo'));
  });

  it('from the panel host root after a click on the offline card, both chords act', async () => {
    const statuses = useSessionStore.getState().statuses;
    useSessionStore.setState({ statuses: { ...statuses, p1: { state: 'disconnected' } } });
    try {
      const host = renderInPanelHost();
      const card = await waitFor(() => {
        const el = document.querySelector('[data-offline-card]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      fireEvent.click(card);
      // The card takes no focus: the click leaves the keyboard on the nearest focusable ancestor, the panel host.
      host.focus();
      expect(await press(host, terminalKey)).toBe(false);
      // A host that is down: the terminal waits for it (and asks main to connect), never a refusal.
      expect(useWaitingTabsStore.getState().byProject.p1).toHaveLength(1);
      host.focus();
      expect(await press(host, agentKey)).toBe(false);
      expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
    } finally {
      useSessionStore.setState({ statuses });
    }
  });

  it('after a dialog is cancelled, wherever it gave the keyboard back, primary+Shift+T opens the New agent dialog', async () => {
    noTabs();
    render(<TerminalWorkspace />);
    await screen.findByText('No tabs yet');
    await openCreateMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'New terminal in another folder…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The menu gives no focus back to its trigger and the dialog's return target (the menu item) is gone.
    const at = document.activeElement ?? document.body;
    expect(await press(at, agentKey)).toBe(false);
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
    expect(h.windowsCreate).not.toHaveBeenCalled();
  });

  it('from a control in another panel, primary+T opens a terminal', async () => {
    render(<TerminalWorkspace />);
    const button = outside('<div data-panel-id="changes" tabindex="-1"><button type="button">Stage</button></div>').querySelector('button')!;
    button.focus();
    expect(await press(button, terminalKey)).toBe(false);
    expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo'));
  });

  it.each([
    ['an input', '<input aria-label="filter" />'],
    ['a textarea (a line note)', '<textarea aria-label="note"></textarea>'],
    ['a contenteditable', '<div contenteditable="true" tabindex="0">words</div>'],
    ['a text box', '<div role="textbox" tabindex="0"></div>'],
    ['a select', '<select aria-label="pick"><option>a</option></select>'],
    ['another panel’s terminal (the Run panel)', '<div class="ac-term"><textarea aria-label="run tty"></textarea></div>'],
  ])('never takes a key typed in %s outside the workspace', async (_what, html) => {
    render(<TerminalWorkspace />);
    const root = outside(html);
    const field = (root.matches('input, textarea, select, [contenteditable], [role="textbox"]') ? root : root.querySelector('textarea'))!;
    expect(await press(field, terminalKey)).toBe(true);
    expect(await press(field, agentKey)).toBe(true);
    nothingCreated();
  });

  it('never acts while a dialog is open, wherever the key is', async () => {
    render(<TerminalWorkspace />);
    outside('<div role="dialog" data-state="open"><button type="button">OK</button></div>');
    expect(await press(focusNothing(), terminalKey)).toBe(true);
    expect(await press(document.body, agentKey)).toBe(true);
    nothingCreated();
  });

  it('never takes a key from an open menu, nor from the page while one is open', async () => {
    render(<TerminalWorkspace />);
    const menu = outside('<div role="menu" data-state="open"><div role="menuitem" tabindex="-1">Copy</div></div>');
    const item = menu.querySelector('[role="menuitem"]')!;
    expect(await press(item, terminalKey)).toBe(true);
    expect(await press(document.body, agentKey)).toBe(true);
    nothingCreated();
    // A menu that is not marked open still owns a key typed inside it.
    menu.removeAttribute('data-state');
    expect(await press(item, terminalKey)).toBe(true);
    nothingCreated();
  });

  it('never takes a key from the All projects area', async () => {
    render(<TerminalWorkspace />);
    const button = outside('<section data-global-area><button type="button">Fix login</button></section>').querySelector('button')!;
    button.focus();
    expect(await press(button, terminalKey)).toBe(true);
    expect(await press(button, agentKey)).toBe(true);
    nothingCreated();
  });

  it('never takes a key from a hidden body (an agent tab that is not the shown one)', async () => {
    useHarnessStore.getState().addTab('p1', { agentId: 'a2', title: 'Other', harness: 'claude', sessionId: null }, false);
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    const hidden = screen.getByLabelText('draft a2');
    expect(hidden.closest('[data-agent-body]')).toHaveClass('hidden');
    expect(await press(hidden, terminalKey)).toBe(true);
    expect(await press(hidden, agentKey)).toBe(true);
    nothingCreated();
    // The shown agent's composer still takes them.
    expect(await press(screen.getByLabelText('draft a1'), terminalKey)).toBe(false);
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
  });

  it('leaves a key another handler already took, during IME composition, held, or with another modifier', async () => {
    // An app-wide handler registered before the workspace's (the window's capture listeners run in that order).
    const take = (e: Event): void => e.preventDefault();
    window.addEventListener('keydown', take, true);
    try {
      render(<TerminalWorkspace />);
      await press(focusNothing(), terminalKey);
      await press(document.body, agentKey);
      nothingCreated();
    } finally {
      window.removeEventListener('keydown', take, true);
    }
    const body = focusNothing();
    await press(body, { ...terminalKey, isComposing: true });
    await press(body, { ...terminalKey, repeat: true });
    await press(body, { ...terminalKey, altKey: true });
    await press(body, { ...terminalKey, metaKey: true });
    await press(body, { ...agentKey, altKey: true });
    nothingCreated();
  });

  it('brings the Terminal panel on screen before it opens what the key asked for, and only for a key it takes', async () => {
    const { useWorkspaceControlsStore } = await import('./workspaceControlsStore');
    const order: string[] = [];
    const showPanel = vi.fn((id: string) => void order.push(`show:${id}`));
    const before = useWorkspaceControlsStore.getState().showPanel;
    useWorkspaceControlsStore.setState({ showPanel });
    h.windowsCreate.mockImplementationOnce(async (req: { hostId: string; directory: string }) => {
      order.push('create');
      return { ok: true, kind: 'terminal', hostId: req.hostId, scopeId: 'p1', directory: req.directory, terminalId: NEW_KEY };
    });
    try {
      render(<TerminalWorkspace />);
      const field = outside('<input aria-label="filter" />');
      await press(field, terminalKey);
      expect(showPanel).not.toHaveBeenCalled();
      await press(focusNothing(), terminalKey);
      expect(order).toEqual(['show:terminal', 'create']);
      await press(focusNothing(), agentKey);
      expect(showPanel).toHaveBeenCalledTimes(2);
      expect(showPanel).toHaveBeenLastCalledWith('terminal');
    } finally {
      useWorkspaceControlsStore.setState({ showPanel: before });
    }
  });

  it('inside this workspace’s terminal the backend keeps primary+T and primary+Shift+T still opens the dialog', async () => {
    render(<TerminalWorkspace />);
    const term = document.createElement('div');
    term.className = 'ac-term';
    const input = document.createElement('textarea');
    term.appendChild(input);
    screen.getByTestId('terminal-body').appendChild(term);
    expect(await press(input, terminalKey)).toBe(true);
    nothingCreated();
    expect(await press(input, agentKey)).toBe(false);
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
  });
});

describe('TerminalWorkspace empty start state (UT17)', () => {
  const newTerminalIn = async (scope: ReturnType<typeof within>): Promise<void> => {
    await act(async () => {
      fireEvent.click(scope.getByRole('button', { name: 'New terminal' }));
    });
  };

  it('shows New terminal / New agent… / New terminal in another folder… instead of a blank body with no tabs', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    render(<TerminalWorkspace />);
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    const empty = within(screen.getByText('No tabs yet').parentElement!);
    expect(Array.from(document.querySelectorAll('[data-empty-strip] button')).map((b) => b.textContent)).toEqual([
      'New terminal',
      'New agent…',
      'New terminal in another folder…',
    ]);
    fireEvent.click(empty.getByRole('button', { name: 'New terminal' }));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo')));
    expect(empty.getByRole('button', { name: 'New agent…' })).toBeEnabled();
  });

  it('its New agent… and New terminal in another folder… open the same dialogs as the create menu', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    render(<TerminalWorkspace />);
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    const empty = within(screen.getByText('No tabs yet').parentElement!);
    fireEvent.click(empty.getByRole('button', { name: 'New terminal in another folder…' }));
    const dialog = await screen.findByRole('dialog', { name: 'New terminal' });
    // With no tab, it starts from the project's own folder.
    expect(within(dialog).getByRole('combobox', { name: 'Folder' })).toHaveValue('/repo');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New terminal' })).toBeNull());
    fireEvent.click(empty.getByRole('button', { name: 'New agent…' }));
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeInTheDocument();
    expect(h.windowsCreate).not.toHaveBeenCalled();
  });

  it('a first terminal main refuses shows as the terminal error state with the reason, and Retry asks main again', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    h.windowsCreate.mockResolvedValueOnce({ ok: false, reason: 'failed', message: 'The terminal could not be opened on This computer: daemon down' });
    render(<TerminalWorkspace />);
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    await newTerminalIn(within(screen.getByText('No tabs yet').parentElement!));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('daemon down');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByText('No tabs yet')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(h.windowsCreate).toHaveBeenCalledTimes(2);
  });

  it('shows a mux start failure as the terminal error state, with Retry and Show in Logs', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    render(<TerminalWorkspace />);
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    act(() => reportMuxCreateFailure('p1', 'The terminal could not be started: daemon down', true));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The terminal could not start');
    expect(alert).toHaveTextContent('daemon down');
    expect(screen.getAllByRole('alert')).toHaveLength(1); // the inline error line does not repeat it
    expect(screen.queryByText('No tabs yet')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show in Logs' })).toBeInTheDocument();
    h.windowsCreate.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith(terminalAt('/repo')));
    expect(screen.queryByText('The terminal could not start')).toBeNull();
  });

  it('shows the terminal error state while the mux has never answered, and Retry asks again', async () => {
    h.ids = [];
    h.termRead = false; // the mux never answered
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    useMuxTopologyStore.getState().evict('p1');
    render(<TerminalWorkspace />);
    expect(screen.queryByText('The terminal could not start')).toBeNull();
    act(() => useMuxTopologyStore.getState().failLoad('p1', 'read mux artifact directory: no such file'));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The terminal could not start');
    expect(alert).toHaveTextContent('read mux artifact directory: no such file');
    expect(screen.getByRole('button', { name: 'Show in Logs' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(useMuxTopologyStore.getState().loadError.p1).toBeUndefined();
    expect(screen.queryByText('The terminal could not start')).toBeNull();
    useMuxTopologyStore.getState().evict('p1');
  });

  it.each([
    ['local', 'no valid local cockpit-mux artifact for darwin-amd64', 'darwin-amd64'],
    ['remote', 'no mux artifact for freebsd-amd64', 'freebsd-amd64'],
  ])('a %s platform with no mux artifact shows the terminal error naming the platform, never a blank panel', async (_where, message, platform) => {
    h.ids = [];
    h.termRead = false; // the mux never answered: there is no daemon for this platform
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    render(<TerminalWorkspace />);
    act(() => useMuxTopologyStore.getState().failLoad('p1', message));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The terminal could not start');
    expect(alert).toHaveTextContent(platform);
    expect(screen.queryByText('No tabs yet')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows no mux error state while the project is not connected (the link, not the mux), and logs nothing', async () => {
    h.ids = [];
    h.termRead = false;
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    useMuxTopologyStore.getState().evict('p1');
    const statuses = useSessionStore.getState().statuses;
    useSessionStore.setState({ statuses: { ...statuses, p1: { state: 'disconnected' } } });
    try {
      render(<TerminalWorkspace />);
      act(() => useMuxTopologyStore.getState().failLoad('p1', 'SSH client is not connected'));
      await act(async () => {});
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('The terminal could not start')).toBeNull();
      // Connected again with the failure still recorded: now it is the mux, and it shows.
      act(() => useSessionStore.setState({ statuses: { ...statuses, p1: { state: 'connected' } } }));
      expect(await screen.findByRole('alert')).toHaveTextContent('SSH client is not connected');
    } finally {
      useSessionStore.setState({ statuses });
      useMuxTopologyStore.getState().evict('p1');
    }
  });

  it('a failure reported while tabs exist never shows as the start failure once the strip empties', async () => {
    h.ids = ['@1'];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    render(<TerminalWorkspace />);
    await act(async () => {});
    // A refused close (the window holds an agent session): the tab stays.
    act(() => reportMuxActionFailure('p1', 'This window holds an agent session.'));
    await act(async () => {});
    // The last tab then closes another way.
    act(() => {
      h.ids = [];
      h.listeners.forEach((l) => l());
    });
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    expect(screen.queryByText('The terminal could not start')).toBeNull();
  });

  it('offers Show in Logs only for a start failure main logged', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
    render(<TerminalWorkspace />);
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    act(() => reportMuxCreateFailure('p1', 'The terminal could not be started: renderer failed', false));
    expect(await screen.findByText('The terminal could not start')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show in Logs' })).toBeNull();
  });

  it('shows it for an agent-only workspace that closed its last agent', async () => {
    h.ids = [];
    useHarnessStore.setState((st) => ({ byProject: { p1: { ...st.byProject.p1!, loaded: true } } }));
    render(<TerminalWorkspace />);
    expect(screen.queryByText('No tabs yet')).toBeNull();
    await act(async () => {
      fireEvent.click(closeBtn('Fix login'));
    });
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
  });

  it('is not shown while any tab exists', () => {
    render(<TerminalWorkspace />);
    expect(screen.queryByText('No tabs yet')).toBeNull();
  });

  it('does not flash before the agent registry was read (a listed host would be a tab)', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: {} }); // local project, registry not loaded yet
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(screen.queryByText('No tabs yet')).toBeNull();
    act(() => useHarnessStore.getState().restore('p1', []));
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
  });

  it('shows it when the agent registry listing failed (not authoritative, but not hidden for good)', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: {}, listFailed: {} });
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(screen.queryByText('No tabs yet')).toBeNull();
    act(() => useHarnessStore.getState().markListFailed('p1'));
    expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
    expect(useHarnessStore.getState().byProject.p1?.loaded ?? false).toBe(false);
  });

  it('enables the agent buttons for a remote project', async () => {
    h.ids = [];
    useHarnessStore.setState({ byProject: {} });
    useProjectsStore.setState({
      projects: [{ id: 'p1', connection: { kind: 'remote', host: 'h', remotePath: '/r' } }] as never,
    });
    try {
      render(<TerminalWorkspace />);
      expect(await screen.findByRole('button', { name: 'New agent…' })).toBeEnabled();
      expect(within(document.querySelector<HTMLElement>('[data-empty-strip]')!).getByRole('button', { name: 'New terminal' })).toBeEnabled();
    } finally {
      useProjectsStore.setState({
        projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never,
      });
    }
  });
});

let revSeq = 0;
/** What main's per-host feed says about an agent of p1. */
function feed(agentId: string, state: AgentAttention['state'], over: Partial<AgentAttention> = {}, projectId = 'p1'): void {
  useAttentionStore
    .getState()
    .apply(projectId, agentId, {
      state,
      pending: state === 'needs-you' ? 1 : 0,
      title: state === 'needs-you' ? 'Run ls' : null,
      rev: (revSeq += 1),
      link: 'attached',
      ...over,
    });
}

describe('closing an agent tab follows the per-host feed (UT6, UT18)', () => {
  // None of these set an AgentPane slot: a tab whose pane has not loaded (or never mounted) is
  // exactly what the feed exists for; the old slot-only check closed such a tab without asking.
  it.each([
    ['needs you', 'needs-you', undefined],
    ['is running', 'running', undefined],
    ['may be running (not attached yet)', 'unknown', { link: 'connecting' as const }],
  ] as const)('asks when the host %s, even with no loaded pane view', async (_n, state, over) => {
    feed('a1', state, over);
    render(<TerminalWorkspace />);
    fireEvent.click(closeBtn('Fix login'));
    expect(await screen.findByText(/ends this agent session/)).toBeInTheDocument();
    expect(h.agentClose).not.toHaveBeenCalled();
  });

  it.each([
    ['is idle', 'idle', undefined],
    ['has ended', 'ended', { link: 'not-running' as const }],
    ["is another profile's", 'unknown', { link: 'other-profile' as const }],
  ] as const)('closes at once when the host %s', async (_n, state, over) => {
    feed('a1', state, over);
    render(<TerminalWorkspace />);
    await act(async () => {
      fireEvent.click(closeBtn('Fix login'));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
  });

  it('a pending (no host yet) tab closes without asking and ends nothing', async () => {
    useHarnessStore.getState().removeTab('p1', 'a1');
    useHarnessStore.getState().addTab(
      'p1',
      { agentId: 'pending-1', title: 'Claude', harness: 'claude', sessionId: null, pending: { cwd: '/repo', phase: 'asking' } },
      true,
    );
    feed('pending-1', 'running'); // even a stray status never makes a hostless tab ask
    render(<TerminalWorkspace />);
    await act(async () => {
      fireEvent.click(closeBtn('Claude'));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.agentClose).not.toHaveBeenCalled();
  });

  it('a terminal tab close is unchanged by the feed: it closes at once, with no confirm', async () => {
    feed('a1', 'needs-you');
    render(<TerminalWorkspace />);
    await act(async () => {
      fireEvent.click(closeBtn('T1'));
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.termClose).toHaveBeenCalledWith('@2');
  });
});

describe('attention on the strip, and the jump command (UT7)', () => {
  const addAgents = (): void => {
    for (const id of ['a2', 'a3']) {
      useHarnessStore.getState().addTab('p1', { agentId: id, title: `Agent ${id}`, harness: 'claude', sessionId: null }, false);
    }
  };

  it('shows needs-you on the tab in words, and clears it when answered', () => {
    feed('a1', 'needs-you');
    render(<TerminalWorkspace />);
    expect(screen.getByRole('tab', { name: /Fix login, needs you$/ })).toBeInTheDocument();
    act(() => feed('a1', 'idle'));
    expect(screen.getByRole('tab', { name: /Fix login$/ })).toBeInTheDocument();
  });

  it('jump selects the next needing tab through the click path, wraps, and never changes projects', async () => {
    const { jumpToNextNeedingYou } = await import('./attentionJump');
    addAgents();
    feed('a2', 'needs-you');
    feed('a3', 'needs-you');
    render(<TerminalWorkspace />);
    const active = () => useWorkspaceTabsStore.getState().byProject.p1!.active;
    act(() => useWorkspaceTabsStore.getState().setActive('p1', 'agent:a1'));
    expect(jumpToNextNeedingYou()).toBe('jumped');
    await waitFor(() => expect(active()).toBe('agent:a2'));
    // It is a click's path: selection AND keyboard focus in the tab's body.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('draft a2')));
    expect(jumpToNextNeedingYou()).toBe('jumped');
    await waitFor(() => expect(active()).toBe('agent:a3'));
    expect(jumpToNextNeedingYou()).toBe('jumped'); // wraps to a2
    await waitFor(() => expect(active()).toBe('agent:a2'));
    expect(useProjectsStore.getState().activeId).toBe('p1');
  });

  it('attention is per project: another project\'s need under the same agent id is never a target', async () => {
    const { jumpToNextNeedingYou } = await import('./attentionJump');
    addAgents();
    feed('a2', 'idle'); // p1's own a2 is idle
    feed('a2', 'needs-you', {}, 'p2');
    render(<TerminalWorkspace />);
    act(() => useWorkspaceTabsStore.getState().setActive('p1', 'agent:a1'));
    expect(jumpToNextNeedingYou()).toBe('none');
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
    expect(useProjectsStore.getState().activeId).toBe('p1');
  });

  it('answering clears the need: jump then reports none and selects nothing', async () => {
    const { jumpToNextNeedingYou } = await import('./attentionJump');
    addAgents();
    feed('a2', 'needs-you');
    render(<TerminalWorkspace />);
    act(() => useWorkspaceTabsStore.getState().setActive('p1', 'agent:a1'));
    act(() => feed('a2', 'running'));
    expect(jumpToNextNeedingYou()).toBe('none');
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a1');
  });

  it('reveals and activates no other panel', async () => {
    const { jumpToNextNeedingYou } = await import('./attentionJump');
    const { useWorkspaceControlsStore } = await import('./workspaceControlsStore');
    const { registerPanelFocus, __resetPanelFocusForTest } = await import('./panelFocus');
    __resetPanelFocusForTest();
    const controls = { openPanel: vi.fn(), revealContent: vi.fn(), choosePreset: vi.fn(), resetTo: vi.fn() };
    useWorkspaceControlsStore.setState({ ...controls, available: true } as never);
    const focused: string[] = [];
    const offs = (['content', 'changes', 'beads', 'terminal'] as const).map((id) => registerPanelFocus(id, () => focused.push(id)));
    addAgents();
    feed('a3', 'needs-you');
    render(<TerminalWorkspace />);
    act(() => useWorkspaceTabsStore.getState().setActive('p1', 'agent:a1'));
    expect(jumpToNextNeedingYou()).toBe('jumped');
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a3'));
    expect(controls.openPanel).not.toHaveBeenCalled();
    expect(controls.revealContent).not.toHaveBeenCalled();
    expect(focused).toEqual([]);
    offs.forEach((off) => off());
  });

  it('is unavailable (and changes nothing) when the terminal group is not mounted', async () => {
    const { jumpToNextNeedingYou } = await import('./attentionJump');
    feed('a1', 'needs-you');
    expect(jumpToNextNeedingYou()).toBe('unavailable');
  });

  it('a held request (a notification click for a project just switched to) is delivered once its tab is listed', async () => {
    const { requestUnifiedSelect } = await import('./unifiedTabNav');
    requestUnifiedSelect('p1', 'agent:a3'); // before the workspace has mounted, and before its tab is listed
    render(<TerminalWorkspace />);
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).not.toBe('agent:a3');
    act(() => addAgents());
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('agent:a3'));
  });
});


describe('two views of one session (UT10)', () => {
  const SID = 'sess-1';
  const realTiming = { ...twoViewsTiming };
  afterEach(async () => {
    // A switch keeps running after its test body returns: let it end before the next test starts.
    await waitFor(() => expect(switchesIdleForTest()).toBe(true), { timeout: 3000 });
    Object.assign(twoViewsTiming, realTiming);
  });
  beforeEach(() => {
    Object.assign(twoViewsTiming, { waitMs: 150, confirmMs: 150, settleMs: 30, pollMs: 10 });
    useMuxTopologyStore.getState().evict('p1');
    useHarnessTabsStore.setState({ byProject: {} });
  });
  const knowSession = (): void =>
    useHarnessStore.setState((s) => ({
      byProject: { p1: { ...s.byProject.p1!, tabs: s.byProject.p1!.tabs.map((t) => ({ ...t, sessionId: SID, cwd: '/repo' })) } },
    }));

  it('offers the toggle only where a harness terminal window exists', async () => {
    knowSession();
    // Main reports a harness terminal window: offered.
    h.harnessSupport.mockResolvedValue({ open: true, resume: true });
    const second = render(<TerminalWorkspace />);
    await act(async () => {});
    expect(screen.getByLabelText('two views a1')).toBeInTheDocument();
    second.unmount();
    // Main reports none (remote project, old build): hidden.
    resetHarnessTerminalSupportCache();
    h.harnessSupport.mockResolvedValue({ open: false, resume: false });
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(screen.queryByLabelText('two views a1')).toBeNull();
  });

  it('is hidden for a remote project even when the backend could', async () => {
    knowSession();
    h.harnessSupport.mockResolvedValue({ open: true, resume: true });
    useProjectsStore.setState({
      projects: [{ id: 'p1', connection: { kind: 'remote', remotePath: '/r' } }] as never,
    });
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(screen.queryByLabelText('two views a1')).toBeNull();
    useProjectsStore.setState({ projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never });
  });

  it('asks a remote project folder’s host whether it runs a harness window only once connected, and offers the dialog’s terminal path', async () => {
    useProjectsStore.setState({ projects: [{ id: 'p1', connection: { kind: 'remote', host: 'h', remotePath: '/r' } }] as never });
    h.harnessSupport.mockResolvedValue({ open: true, resume: true });
    useSessionStore.setState({ statuses: { p1: { state: 'connecting' } } } as never);
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(h.harnessSupport).not.toHaveBeenCalled();
    await act(async () => useSessionStore.setState({ statuses: { p1: { state: 'connected' } } } as never));
    expect(h.harnessSupport).toHaveBeenCalledWith('p1');
    // The two-view switch stays off this computer.
    expect(screen.queryByLabelText('two views a1')).toBeNull();
    useProjectsStore.setState({ projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never });
  });

  it('is offered on a mux project with no terminal window: the harness window is then the first', async () => {
    knowSession();
    h.harnessSupport.mockResolvedValue({ open: true, resume: true });
    const ids = h.ids;
    h.ids = [];
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(screen.getByLabelText('two views a1')).toBeInTheDocument();
    h.ids = ids;
  });

  it('shows why a mux terminal could not be started, and keeps another project\'s failure for when the user is back', async () => {
    render(<TerminalWorkspace />);
    await act(async () => {});
    act(() => reportMuxCreateFailure('p2', 'p2 failed', true));
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => reportMuxCreateFailure('p1', 'The terminal could not be started: daemon down', true));
    expect((await screen.findByRole('alert')).textContent).toContain('daemon down');
    expect(takeToggleNotice('p2')).toBe('p2 failed');
  });

  it('switches an idle session at once: ends the host and opens the same session id in a terminal tab', async () => {
    knowSession();
    h.harnessSupport.mockResolvedValue({ open: true, resume: false });
    setAgentState('idle');
    render(<TerminalWorkspace />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByLabelText('two views a1'));
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1', switchToTerminal: true });
    expect(h.termCreate).toHaveBeenCalledWith('/repo', { harness: 'claude', cwd: '/repo', resume: SID });
  });

  it.each([['a running turn', 'running', 0], ['an approval', 'waiting', 1]] as const)(
    'confirms first while %s is pending, and Keep ends nothing',
    async (_name, state, pending) => {
      knowSession();
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      setAgentState(state, pending);
      render(<TerminalWorkspace />);
      await act(async () => {});
      fireEvent.click(screen.getByLabelText('two views a1'));
      expect(await screen.findByText(/to the terminal view\?$/)).toBeInTheDocument();
      expect(h.agentClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
      expect(h.agentClose).not.toHaveBeenCalled();
      expect(h.termCreate).not.toHaveBeenCalled();
      fireEvent.click(screen.getByLabelText('two views a1'));
      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Switch and end the native session' }));
      });
      expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1', switchToTerminal: true });
    },
  );

  it('shows a refusal in the workspace and leaves the native tab alone', async () => {
    knowSession();
    h.harnessSupport.mockResolvedValue({ open: true, resume: true });
    h.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    setAgentState('idle');
    render(<TerminalWorkspace />);
    await act(async () => {});
    await act(async () => {
      fireEvent.click(screen.getByLabelText('two views a1'));
    });
    expect((await screen.findByRole('alert')).textContent).toContain('no longer approved');
    expect(h.agentClose).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().byProject.p1!.tabs).toHaveLength(1);
  });

  describe('the terminal tab of a harness session', () => {
    const link = { harness: 'claude' as const, sessionId: SID, cwd: '/repo', title: 'Fix login', draft: 'held' };

    it('offers the switch back to the native view, which restarts a host with the same session id', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: false });
      h.start.mockResolvedValue('a2');
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      // A close as the real backend does it: resolves late, and only then does the window leave the list.
      let startedAfterGone: boolean | null = null;
      h.termClose.mockImplementation(async (id: string) => {
        await new Promise((r) => setTimeout(r, 60));
        h.ids = h.ids.filter((x) => x !== id);
        h.listeners.forEach((l) => l());
      });
      h.start.mockImplementation(async () => {
        startedAfterGone = !h.ids.includes('@1');
        return 'a2';
      });
      render(<TerminalWorkspace />);
      await act(async () => {});
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Native view' }));
      });
      await waitFor(() => expect(h.start).toHaveBeenCalled());
      expect(h.termClose).toHaveBeenCalledWith('@1');
      expect(startedAfterGone).toBe(true); // the host started only after the terminal window was gone
      expect(h.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'claude', resume: SID, title: 'Fix login' });
      expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toContain('a2');
    });

    it('a workspace unmounted while the terminal is being closed still completes the switch (nothing is left unlinked and neither view)', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: false });
      h.start.mockResolvedValue('a2');
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      h.termClose.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      const view = render(<TerminalWorkspace />);
      await act(async () => {});
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Native view' }));
      });
      view.unmount();
      await waitFor(() => expect(h.start).toHaveBeenCalled());
      await waitFor(() => expect(switchesIdleForTest()).toBe(true));
      expect(useHarnessStore.getState().byProject.p1!.tabs.map((t) => t.agentId)).toContain('a2');
      expect(useHarnessTabsStore.getState().byProject.p1?.['term:mux:e:@1']).toBeUndefined();
    });

    it('a project switch during a switch to the terminal keeps its failure for when the user returns', async () => {
      knowSession();
      h.harnessSupport.mockResolvedValue({ open: true, resume: false });
      setAgentState('idle');
      h.agentClose.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      h.start.mockResolvedValue('a2');
      render(<TerminalWorkspace />);
      await act(async () => {});
      await act(async () => {
        fireEvent.click(screen.getByLabelText('two views a1'));
      });
      await act(async () => useProjectsStore.setState({ activeId: 'p2' })); // away while the host is being stopped
      await waitFor(() => expect(switchesIdleForTest()).toBe(true));
      expect(h.start).toHaveBeenCalledTimes(1); // the native view came back: not neither view
      expect(screen.queryByRole('alert')).toBeNull(); // nothing is written into the other project's pane
      await act(async () => useProjectsStore.setState({ activeId: 'p1' }));
      expect((await screen.findByRole('alert')).textContent).toContain('native view was restored');
    });

    it('the ⌘W hand-off claims only linked harness windows, and asks the same confirmation as the strip', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: false });
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      render(<TerminalWorkspace />);
      await act(async () => {});
      expect(closeUnifiedHarnessTerminal('p1', '@2')).toBe(false); // a plain terminal: the backend closes it
      act(() => void closeUnifiedHarnessTerminal('p1', '@1'));
      expect(await screen.findByText(/^Close “.*”\?$/)).toBeInTheDocument();
    });

    it('shows no bar on a plain terminal tab', async () => {
      render(<TerminalWorkspace />);
      await act(async () => {});
      expect(screen.queryByRole('button', { name: 'Native view' })).toBeNull();
    });

    it('recognises a harness window after a reload from the daemon’s stored spec, and not a plain terminal', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      h.harnessInfo.mockImplementation(async (key: string) =>
        key === 'k-tui' ? { harness: 'codex', sessionId: 'thread-9', cwd: '/repo', recovered: false } : null,
      );
      useMuxTopologyStore.getState().commit('p1', exitedPaneSnapshot(false) as never);
      render(<TerminalWorkspace />);
      await act(async () => {});
      expect(h.harnessInfo).toHaveBeenCalledWith('k-tui', 'p1');
      expect(await screen.findByRole('button', { name: 'Native view' })).toBeInTheDocument();
      expect(useHarnessTabsStore.getState().byProject.p1!['term:mux:e:@1']).toMatchObject({ harness: 'codex', sessionId: 'thread-9' });
    });

    it('stays a plain terminal when the daemon holds no spec for the window', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      useMuxTopologyStore.getState().commit('p1', exitedPaneSnapshot(false) as never);
      render(<TerminalWorkspace />);
      await act(async () => {});
      expect(h.harnessInfo).toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'Native view' })).toBeNull();
    });

    const exitedPaneSnapshot = (exited: boolean, revision = 1) =>
      muxSnapshot({
        revision,
        sessions: [
          muxSession({
            windows: [
              muxWindow({ windowId: '@1', panes: [muxPane({ paneId: 'pn', key: 'k-tui', exited })] }),
            ],
          }),
        ],
      });

    it('offers Resume only for a recovered pane on a daemon that can respawn, and starts it by the pane key', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      h.harnessInfo.mockImplementation(async (key: string) =>
        key === 'k-tui' ? { harness: 'claude', sessionId: SID, cwd: '/repo', recovered: true } : null,
      );
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      useMuxTopologyStore.getState().commit('p1', exitedPaneSnapshot(true) as never);
      render(<TerminalWorkspace />);
      await act(async () => {});
      const resume = await screen.findByRole('button', { name: 'Resume' });
      await act(async () => {
        fireEvent.click(resume);
      });
      expect(h.harnessResume).toHaveBeenCalledWith('k-tui', 'p1');
    });

    /** A mux topology of one window per entry: `[windowId, paneKeys...]`, every pane exited. */
    const windowsSnapshot = (revision: number, windows: Array<[string, ...string[]]>, exited = true) =>
      muxSnapshot({
        revision,
        sessions: [
          muxSession({
            windows: windows.map(([windowId, ...keys]) =>
              muxWindow({
                windowId,
                panes: keys.map((key) => muxPane({ paneId: `pn-${key}`, key, exited })),
              }),
            ),
          }),
        ],
      });

    it('Resume targets the exited pane that has a recorded harness spec, not the first exited pane', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      // The window holds an exited plain shell pane first, then the exited harness pane.
      h.harnessInfo.mockImplementation(async (key: string) =>
        key === 'k-tui' ? { harness: 'claude', sessionId: SID, cwd: '/repo', recovered: true } : null,
      );
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      useMuxTopologyStore.getState().commit('p1', windowsSnapshot(1, [['@1', 'k-shell', 'k-tui']]) as never);
      render(<TerminalWorkspace />);
      const resume = await screen.findByRole('button', { name: 'Resume' });
      await act(async () => fireEvent.click(resume));
      expect(h.harnessResume).toHaveBeenCalledWith('k-tui', 'p1');
    });

    it('recognises EVERY harness window after a reload, not only the one on screen', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      h.harnessInfo.mockImplementation(async (key: string) =>
        key === 'k2' ? { harness: 'codex', sessionId: 'thread-2', cwd: '/repo', recovered: false } : null,
      );
      // @1 (on screen) is a plain terminal; the background window @2 runs a harness.
      useMuxTopologyStore.getState().commit('p1', windowsSnapshot(1, [['@1', 'k1'], ['@2', 'k2']], false) as never);
      render(<TerminalWorkspace />);
      await waitFor(() => expect(useHarnessTabsStore.getState().byProject.p1?.['term:mux:e:@2']).toMatchObject({ sessionId: 'thread-2' }));
      expect(useHarnessTabsStore.getState().byProject.p1?.['term:mux:e:@1']).toBeUndefined();
    });

    it('retries a lookup that FAILED on the next topology change, and never re-asks about a plain terminal', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      h.harnessInfo.mockRejectedValueOnce(new Error('mux busy')).mockImplementation(async (key: string) =>
        key === 'k1' ? { harness: 'claude', sessionId: SID, cwd: '/repo', recovered: false } : null,
      );
      useMuxTopologyStore.getState().commit('p1', windowsSnapshot(1, [['@1', 'k1'], ['@2', 'k2']], false) as never);
      render(<TerminalWorkspace />);
      await waitFor(() => expect(h.harnessInfo).toHaveBeenCalledTimes(2)); // k1 failed, k2 answered null
      expect(useHarnessTabsStore.getState().byProject.p1?.['term:mux:e:@1']).toBeUndefined();
      await act(async () => {
        useMuxTopologyStore.getState().commit('p1', windowsSnapshot(2, [['@1', 'k1'], ['@2', 'k2']], false) as never);
      });
      await waitFor(() => expect(useHarnessTabsStore.getState().byProject.p1?.['term:mux:e:@1']).toMatchObject({ sessionId: SID }));
      // k2 is a plain terminal (answered null): asked once only.
      expect(h.harnessInfo.mock.calls.filter((c) => c[0] === 'k2')).toHaveLength(1);
    });

    it('the picker knows a session open in a TERMINAL tab: Show selects it, and Resume / Open in terminal are disabled for it', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: false });
      h.listSessions.mockResolvedValue([{ id: SID, title: 'Fix login', updatedAt: Date.now() - 3_600_000 }]);
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@2', link);
      render(<TerminalWorkspace />);
      await act(async () => {});
      await openAgentDialog();
      fireEvent.click(await screen.findByRole('radio', { name: /Fix login/ }));
      expect(screen.getByRole('button', { name: 'Resume' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Open in terminal' })).toBeDisabled();
      fireEvent.click(await screen.findByRole('button', { name: 'Show' }));
      expect(h.select).toHaveBeenLastCalledWith('@2');
      expect(h.startSession).not.toHaveBeenCalled();
    });

    describe('Open in terminal where the strip has no terminal tab', () => {
      const openFromDialog = async (): Promise<void> => {
        h.harnessSupport.mockResolvedValue({ open: true, resume: false });
        h.listSessions.mockResolvedValue([]);
        render(<TerminalWorkspace />);
        await act(async () => {});
        await openAgentDialog();
        const button = await screen.findByRole('button', { name: 'Open in terminal' });
        await waitFor(() => expect(button).toBeEnabled());
        await act(async () => fireEvent.click(button));
      };
      const creates = (): void => {
        h.termCreate.mockImplementation(async () => {
          h.ids = ['@9'];
          h.listeners.forEach((l) => l());
          return '@9';
        });
      };

      for (const [what, agents] of [['an empty strip', false], ['agent tabs only', true]] as const) {
        it(`opens a tab on ${what}`, async () => {
          const ids = h.ids;
          h.ids = [];
          if (agents) knowSession();
          else useHarnessStore.setState({ byProject: {} });
          creates();
          await openFromDialog();
          await waitFor(() =>
            expect(useHarnessTabsStore.getState().byProject.p1?.['term:mux:e:@9']).toMatchObject({ harness: 'claude', cwd: '/repo' }),
          );
          await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
          h.ids = ids;
        });
      }

      it('shows the reason when the window cannot be created', async () => {
        const ids = h.ids;
        h.ids = [];
        useHarnessStore.setState({ byProject: {} });
        h.termCreate.mockRejectedValue(new Error('The terminal could not be opened on This computer: daemon down'));
        await openFromDialog();
        expect((await screen.findByRole('alert')).textContent).toContain('daemon down');
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        h.ids = ids;
      });
    });

    it('closing a harness terminal tab asks first (it cannot know a turn is running), then ends it', async () => {
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      render(<TerminalWorkspace />);
      await act(async () => {});
      fireEvent.click(closeBtn('T0'));
      expect(await screen.findByText(/^Close “.*”\?$/)).toBeInTheDocument();
      expect(h.termClose).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
      expect(h.termClose).not.toHaveBeenCalled();
      fireEvent.click(closeBtn('T0'));
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'End harness and close tab' })));
      expect(h.termClose).toHaveBeenCalledWith('@1');
      // A plain terminal tab still closes at once.
      fireEvent.click(closeBtn('T1'));
      await waitFor(() => expect(h.termClose).toHaveBeenCalledWith('@2'));
    });

    it('offers no Resume for a live pane or a daemon without pane.respawn', async () => {
      h.harnessSupport.mockResolvedValue({ open: true, resume: true });
      useHarnessTabsStore.getState().set('p1', 'term:mux:e:@1', link);
      useMuxTopologyStore.getState().commit('p1', exitedPaneSnapshot(false) as never);
      const live = render(<TerminalWorkspace />);
      await act(async () => {});
      expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
      live.unmount();
      resetHarnessTerminalSupportCache();
      h.harnessSupport.mockResolvedValue({ open: true, resume: false });
      useMuxTopologyStore.getState().resetAll();
      useMuxTopologyStore.getState().commit('p1', { ...exitedPaneSnapshot(true), revision: 9 } as never);
      render(<TerminalWorkspace />);
      await act(async () => {});
      expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    });
  });
});

describe('agent panes placed in the mux topology (inSplit, ended, focus, beside)', () => {
  const pane = (paneId: string, key: string, kind: 'terminal' | 'agent') =>
    muxPane({ sessionId: `ps-${paneId}`, paneId, key, kind, hostRef: kind === 'agent' ? 'h/x' : null });
  /** `@1`: a terminal pane and agent a1's pane (a split). `w2`: agent a2 alone (its own tab). */
  const topology = muxSnapshot({
    sessions: [
      muxSession({
        windows: [
          muxWindow({ windowId: '@1', activePaneId: 'pt', panes: [pane('pt', 'kt', 'terminal'), pane('pa1', 'agent:a1', 'agent')] }),
          muxWindow({ windowId: 'w2', panes: [pane('pa2', 'agent:a2', 'agent')] }),
        ],
      }),
    ],
  });
  const report = (canCreate = true): AgentPanesReport => ({
    projectId: 'p1', supported: true, canCreate, created: [],
    panes: [
      { agentId: 'a1', key: 'agent:a1', state: 'live', paneId: 'pa1', sessionId: 'ps-pa1', windowId: '@1', logicalSessionId: 's1' },
      { agentId: 'a2', key: 'agent:a2', state: 'ended', paneId: 'pa2', sessionId: 'ps-pa2', windowId: 'w2', logicalSessionId: 's1' },
    ],
  });

  beforeEach(() => {
    h.ids = ['@1'];
    useMuxTopologyStore.getState().resetAll();
    useMuxTopologyStore.getState().commit('p1', topology as never);
    useAgentPanesStore.setState({ byProject: {}, pending: {} });
    useHarnessStore.getState().addTab('p1', { agentId: 'a2', title: 'Reviewer', harness: 'codex', sessionId: null }, false);
    useAgentPanesStore.getState().apply(report());
  });

  it('an in-split agent has no own body (the split shows it): one AgentPane, mounted once, outside the hidden tab bodies', async () => {
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(document.getElementById('ut-panel-agent-a1')).toBeNull();
    expect(h.mounts.agent.a1).toBe(1);
    // Its body lives in the host element the pane tree's leaf takes (the panel is a stand-in here: detached).
    const host = useAgentPaneHosts.getState().hosts[agentHostKey('p1', 'a1')]!;
    expect(host.querySelector('textarea[aria-label="draft a1"]')).not.toBeNull();
    // Selecting its tab keeps the terminal body shown (the agent is inside it), never a hidden one.
    fireEvent.click(tab('Fix login'));
    expect(screen.getByTestId('terminal-body').parentElement!.className).not.toContain('hidden');
    expect(h.mounts.agent.a1).toBe(1);
  });

  it('selecting an in-split agent\'s tab follows its worktree too (follow terminal cwd on)', async () => {
    setAgentState('idle');
    useAgentStore.setState((s) => ({
      bySlot: { ...s.bySlot, [agentSlotKey('p1', 'a1')]: { ...s.bySlot[agentSlotKey('p1', 'a1')]!, cwd: '/repo-wt/feature' } },
    }));
    useWorktreeStore.setState({
      byLocation: { [K1]: { worktrees: [{ path: '/repo' }, { path: '/repo-wt/feature' }], activeWorktree: '/repo' } } as never,
    });
    useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: true } }));
    try {
      render(<TerminalWorkspace />);
      await act(async () => {});
      fireEvent.click(tab('Fix login'));
      // The terminal body stays shown (the agent is in its split), and Changes/Explorer follow the agent.
      expect(screen.getByTestId('terminal-body').parentElement!.className).not.toContain('hidden');
      await waitFor(() => expect(useWorktreeStore.getState().byLocation[K1]?.activeWorktree).toBe('/repo-wt/feature'));
    } finally {
      useWorktreeStore.setState({ byLocation: {} });
      useSettingsStore.setState((st) => ({ settings: { ...st.settings, followTerminalCwd: false } }));
    }
  });

  it('an in-split agent whose tab was closed mounts no body, even before main\'s next report drops it (no ghost)', async () => {
    useHarnessStore.getState().removeTab('p1', 'a1');
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(h.mounts.agent.a1).toBeUndefined();
    expect(useAgentPaneHosts.getState().hosts[agentHostKey('p1', 'a1')]).toBeUndefined();
  });

  it('an ended agent in its own window shows ended in place, in its own body', async () => {
    render(<TerminalWorkspace />);
    await act(async () => {});
    fireEvent.click(tab('Reviewer'));
    const body = document.getElementById('ut-panel-agent-a2')!;
    expect(body.className).not.toContain('hidden');
    expect(body.textContent).toContain('This agent session ended');
    expect(h.mounts.agent.a2).toBeUndefined();
  });

  it('with no report (cleared on a disconnect, not answered yet) nothing is in the split: the agent keeps its own body', async () => {
    useAgentPanesStore.setState({ byProject: {}, pending: {} });
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(document.getElementById('ut-panel-agent-a1')).not.toBeNull();
    expect(useAgentPaneHosts.getState().hosts[agentHostKey('p1', 'a1')]).toBeUndefined();
    expect(h.mounts.agent.a1).toBe(1);
  });

  it('focusing the panel while an in-split agent is the selected tab focuses its composer, not the window\'s terminal', async () => {
    let override: (() => void) | null = null;
    render(
      <PanelFocusProvider value={(f) => (override = f)}>
        <TerminalWorkspace />
      </PanelFocusProvider>,
    );
    await act(async () => {});
    // The pane tree's leaf shows the host inside the terminal body (what AgentPaneSlot does).
    screen.getByTestId('terminal-body').appendChild(useAgentPaneHosts.getState().hosts[agentHostKey('p1', 'a1')]!);
    fireEvent.click(tab('Fix login'));
    const terminalFocus = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, terminalFocus);
    try {
      act(() => override!());
      expect(document.activeElement).toBe(screen.getByLabelText('draft a1'));
      expect(terminalFocus).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(FOCUS_TERMINAL_EVENT, terminalFocus);
    }
  });

  it('"beside this pane" is offered only once the daemon is proven to create agent panes', async () => {
    useAgentPanesStore.getState().apply(report(false));
    const first = render(<TerminalWorkspace />);
    await act(async () => {});
    fireEvent.click(tab('T0'));
    await openCreateMenu();
    expect(screen.queryByRole('menuitem', { name: /beside this pane/ })).toBeNull();
    first.unmount();
    useAgentPanesStore.getState().apply(report(true));
    render(<TerminalWorkspace />);
    await act(async () => {});
    fireEvent.click(tab('T0'));
    await openCreateMenu();
    expect(await screen.findByRole('menuitem', { name: /New Claude session beside this pane/ })).toBeTruthy();
  });

  it('offers a "beside this pane" entry for every harness, Pi included, and starts the one chosen (tqme.49)', async () => {
    h.start.mockResolvedValue('a3');
    render(<TerminalWorkspace />);
    await act(async () => {});
    fireEvent.click(tab('T0'));
    await openCreateMenu();
    const beside = (await screen.findAllByRole('menuitem', { name: /beside this pane$/ })).map((el) => el.textContent);
    expect(beside).toEqual(NATIVE_HARNESS_IDS.map((id) => `New ${HARNESS_LABELS[id]} session beside this pane`));
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'New Pi session beside this pane' }));
    });
    await waitFor(() =>
      expect(h.start).toHaveBeenCalledWith({
        projectId: 'p1',
        cwd: '/repo',
        harness: 'pi',
        title: 'Pi',
        place: { paneId: 'pt', direction: 'horizontal' },
      }),
    );
    expect(h.consentCheck).toHaveBeenCalledWith('pi', '/repo', 'p1');
  });
});

describe('one way to start an agent with a choice, for every harness', () => {
  const emptyStrip = (): void => {
    h.ids = [];
    useHarnessStore.setState({ byProject: { p1: { tabs: [], active: null, loaded: true } } });
  };
  const noDirectory = (): void =>
    void useProjectsStore.setState({ projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '' } }] as never });
  const restoreProject = (): void =>
    void useProjectsStore.setState({ projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never });

  it('the create menu has no entry per harness: New terminal, New agent…, New terminal in another folder…', async () => {
    render(<TerminalWorkspace />);
    await openCreateMenu();
    const names = screen.getAllByRole('menuitem').map((el) => el.getAttribute('aria-label') ?? el.textContent ?? '');
    expect(names.filter((n) => !/beside this pane$/.test(n)).map((n) => n.replace(/Ctrl\+(Shift\+)?T$/, ''))).toEqual([
      'New terminal',
      'New agent…',
      'New terminal in another folder…',
    ]);
    for (const id of HARNESS_IDS) expect(screen.queryByRole('menuitem', { name: `New ${HARNESS_LABELS[id]} session` })).toBeNull();
  });

  it('an agent tab opened with no dialog starts Pi through agent:start in the project directory', async () => {
    h.start.mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    await newAgentTab('pi');
    expect(h.consentCheck).toHaveBeenCalledWith('pi', '/repo', 'p1');
    // The renderer names no tool level: main takes it from the session's record.
    await waitFor(() => expect(h.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'pi', title: 'Pi' }));
    await waitFor(() =>
      expect(useHarnessStore.getState().byProject.p1!.tabs.find((t) => t.agentId === 'a2')).toMatchObject({ harness: 'pi', cwd: '/repo' }),
    );
  });

  it('an unapproved directory asks first, then Start records Pi consent and starts Pi', async () => {
    h.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    h.start.mockResolvedValue('a2');
    render(<TerminalWorkspace />);
    await newAgentTab('pi');
    expect(await screen.findByText('Start this session?')).toBeInTheDocument();
    expect(h.start).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    });
    expect(h.consentRecord).toHaveBeenCalledWith('pi', '/repo', 'p1');
    expect(h.start).toHaveBeenCalledWith({ projectId: 'p1', cwd: '/repo', harness: 'pi', title: 'Pi' });
  });

  it('with no project directory New agent… is disabled with the reason, in the menu and in the empty strip', async () => {
    noDirectory();
    try {
      const first = render(<TerminalWorkspace />);
      await openCreateMenu();
      const item = screen.getByRole('menuitem', { name: 'New agent…' });
      expect(item).toHaveAttribute('data-disabled');
      expect(item).toHaveAttribute('title', 'This project has no directory to start an agent session in.');
      first.unmount();
      emptyStrip();
      render(<TerminalWorkspace />);
      expect(await screen.findByText('No tabs yet')).toBeInTheDocument();
      const button = screen.getByRole('button', { name: 'New agent…' });
      expect(button).toBeDisabled();
      expect(button).toHaveAttribute('title', 'This project has no directory to start an agent session in.');
      expect(h.start).not.toHaveBeenCalled();
      expect(h.startSession).not.toHaveBeenCalled();
    } finally {
      restoreProject();
    }
  });

  it('with no project directory a new terminal still opens, where the backend starts a shell by default', async () => {
    noDirectory();
    try {
      render(<TerminalWorkspace />);
      await newTerminal();
      // No folder to name: main's create needs one, so the backend's own default stands.
      expect(h.windowsCreate).not.toHaveBeenCalled();
      expect(h.termCreate).toHaveBeenCalledTimes(1);
    } finally {
      restoreProject();
    }
  });
});

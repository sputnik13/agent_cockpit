// @vitest-environment jsdom
/** The hand-off host the workspace registers (UT8 command into a terminal tab, UT9 selection into a composer). */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { resetHarnessTerminalSupportCache } from './twoViews';
import type { TerminalTabsSource, TerminalTab } from './terminalTabsSource';

const h = vi.hoisted(() => ({
  auth: true,
  ids: ['@1', '@2'] as string[],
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
  currentDir: vi.fn(),
  mounts: { terminal: 0, agent: {} as Record<string, number> },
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
        availability: vi.fn().mockResolvedValue({ claude: { available: true }, codex: { available: true } }),
        listSessions: h.listSessions,
        consentCheck: h.consentCheck,
        consentRecord: h.consentRecord,
        chooseDir: vi.fn(),
      },
      terminal: { harnessSupport: h.harnessSupport, harnessInfo: h.harnessInfo, harnessResume: h.harnessResume },
    },
    useSessionStore,
    useProjectsStore,
  };
});

vi.mock('./terminalTabsSource', () => ({
  terminalTabsSource: (_b: string, projectId: string): TerminalTabsSource => ({
    backend: 'control',
    projectId,
    get authoritative() {
      return h.auth;
    },
    list() {
      const tabs: TerminalTab[] = h.ids.map((id, i) => {
        const key = { kind: 'terminal' as const, backend: 'control' as const, epoch: 'e', id };
        return { key, id: `term:control:e:${id}`, label: `T${i}`, active: i === h.activeIdx };
      });
      return { tabs, keys: tabs.map((t) => t.key), authoritative: h.auth };
    },
    select: h.select,
    create: h.termCreate,
    currentDirectory: h.currentDir,
    rename: vi.fn().mockResolvedValue(undefined),
    close: h.termClose,
    subscribe: (l) => {
      h.listeners.add(l);
      return () => h.listeners.delete(l);
    },
  }),
}));

const jump = vi.hoisted(() => ({ jumpToNextNeedingYou: vi.fn() }));
vi.mock('./attentionJump', () => ({ jumpToNextNeedingYou: jump.jumpToNextNeedingYou }));

const typed = vi.hoisted(() => ({ typeAtPrompt: vi.fn() }));
vi.mock('./terminalInput', () => ({ typeAtPrompt: typed.typeAtPrompt }));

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
    AgentPane: ({ agentId, active }: { agentId: string; active: boolean }) => {
      const [draft, setDraft] = React.useState('');
      React.useEffect(
        () => void (h.mounts.agent[agentId] = (h.mounts.agent[agentId] ?? 0) + 1),
        [agentId],
      );
      return (
        <textarea
          aria-label={`draft ${agentId}`}
          data-active={String(active)}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      );
    },
  };
});

import { useSettingsStore } from '../settings';
import { useProjectsStore } from '../providerClient';
import { useHarnessStore } from '../agent/harnessStore';
import { resetAgentStoreForTest } from '../agent/agentStore';
import { useAttentionStore } from '../agent/attentionStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { TerminalWorkspace } from './TerminalWorkspace';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { useDraftStore } from '../agent/draftStore';
import { handoffHost, requestAskAgent, useAskAgentStore } from './handoff';
import { useAttentionJumpShortcut } from './useAttentionJumpShortcut';

beforeEach(() => {
  resetHarnessTerminalSupportCache();
  h.harnessSupport.mockReset().mockResolvedValue({ open: false, resume: false });
  h.harnessInfo.mockReset().mockResolvedValue(null);
  h.harnessResume.mockReset().mockResolvedValue(undefined);
  cleanup();
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useHarnessStore
    .getState()
    .addTab('p1', { agentId: 'a1', title: 'Fix login', harness: 'claude', sessionId: null }, false);
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, terminalBackend: 'control-mode' },
  }));
  h.ids = ['@1', '@2'];
  h.auth = true;
  h.activeIdx = 0;
  useProjectsStore.setState({ activeId: 'p1', projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] as never });
  h.mounts = { terminal: 0, agent: {} };
  h.select.mockReset().mockResolvedValue(undefined);
  h.start.mockReset();
  h.termClose.mockReset().mockResolvedValue(undefined);
  h.agentClose.mockReset().mockResolvedValue(undefined);
  h.listSessions.mockReset().mockResolvedValue([]);
  h.consentCheck.mockReset().mockResolvedValue({ consented: true, path: '/repo' });
  h.consentRecord.mockReset().mockResolvedValue('/repo');
  h.termCreate.mockReset().mockResolvedValue(null);
  h.currentDir.mockReset().mockResolvedValue(null);
  resetAgentStoreForTest();
  useAttentionStore.setState({ byProject: {} });
  useDraftStore.setState({ byKey: {} });
  useAskAgentStore.setState({ request: null });
  typed.typeAtPrompt.mockReset().mockResolvedValue({ ok: true });
  jump.jumpToNextNeedingYou.mockReset();
});


const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(name) });
const T = (id: string) => `term:control:e:${id}`;
const host = () => handoffHost('p1')!;
const removeTerminal = (id: string): void => {
  h.ids = h.ids.filter((x) => x !== id);
  act(() => h.listeners.forEach((l) => l()));
};

describe('hand-off host: command into a terminal tab (UT8)', () => {
  it('lists the live terminal tabs by their strip labels, marking the one showing', () => {
    render(<TerminalWorkspace />);
    expect(host().terminalTabs()).toEqual([
      { id: T('@1'), label: 'T0', active: true },
      { id: T('@2'), label: 'T1', active: false },
    ]);
    expect(host().agentTabs()).toEqual([{ agentId: 'a1', label: 'Fix login', harness: 'claude' }]);
  });

  it('types into the chosen tab\'s active pane, then selects and focuses that tab; the command has no newline and no draft is touched', async () => {
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login')); // an agent tab is showing, as when its approval is on screen
    const focus = vi.fn();
    window.addEventListener(FOCUS_TERMINAL_EVENT, focus);
    const result = await act(() => host().typeInTerminal({ tabId: T('@2') }, 'git status'));
    expect(result).toEqual({ ok: true });
    expect(typed.typeAtPrompt).toHaveBeenCalledTimes(1);
    const [projectId, key, text] = typed.typeAtPrompt.mock.calls[0]!;
    expect(projectId).toBe('p1');
    expect(key).toMatchObject({ kind: 'terminal', backend: 'control', id: '@2' });
    expect(text).toBe('git status');
    // Selected through the strip's own path and focused.
    expect(h.select).toHaveBeenLastCalledWith('@2');
    await waitFor(() => expect(focus).toHaveBeenCalled());
    window.removeEventListener(FOCUS_TERMINAL_EVENT, focus);
    expect(screen.getByLabelText('draft a1').parentElement!.className).toContain('hidden');
    expect(useDraftStore.getState().byKey).toEqual({});
  });

  it('refuses a multi-line command at send time and types nothing', async () => {
    render(<TerminalWorkspace />);
    const result = await act(() => host().typeInTerminal({ tabId: T('@2') }, 'echo a\nrm -rf x'));
    expect(result).toMatchObject({ ok: false, reason: 'refused' });
    expect(typed.typeAtPrompt).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('a tab closed between choosing and sending is reported gone: nothing typed, nothing selected', async () => {
    render(<TerminalWorkspace />);
    removeTerminal('@2');
    const result = await act(() => host().typeInTerminal({ tabId: T('@2') }, 'ls'));
    expect(result).toMatchObject({ ok: false, reason: 'tab-gone' });
    expect(typed.typeAtPrompt).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('a failed or refused typing selects nothing', async () => {
    typed.typeAtPrompt.mockResolvedValue({ ok: false, reason: 'refused', message: 'Input broadcast is on' });
    render(<TerminalWorkspace />);
    const result = await act(() => host().typeInTerminal({ tabId: T('@2') }, 'ls'));
    expect(result).toEqual({ ok: false, reason: 'refused', message: 'Input broadcast is on' });
    expect(h.select).not.toHaveBeenCalled();
  });

  it('reveals the tab (without moving focus) only when the pane needs showing', async () => {
    typed.typeAtPrompt.mockImplementation(async (_p, _k, _t, reveal: () => void) => {
      reveal();
      return { ok: true };
    });
    render(<TerminalWorkspace />);
    await act(() => host().typeInTerminal({ tabId: T('@2') }, 'ls'));
    expect(h.select).toHaveBeenCalledWith('@2');
  });

  it('"New terminal" opens a tab in the launching directory, waits for it, and types there', async () => {
    h.termCreate.mockImplementation(async () => {
      // The backend reports the new tab a beat after the create call returns.
      setTimeout(() => {
        h.ids = [...h.ids, '@3'];
        h.listeners.forEach((l) => l());
      }, 120);
      return null;
    });
    render(<TerminalWorkspace />);
    fireEvent.click(tab('Fix login'));
    // Real timers and the scheduler, not act(): the render that lists the new tab must happen mid-call.
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    let result;
    try {
      result = await host().typeInTerminal('new', 'make test');
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(result).toEqual({ ok: true });
    expect(h.termCreate).toHaveBeenCalledTimes(1);
    expect(h.termCreate).toHaveBeenCalledWith('/repo'); // the agent tab's directory, not the backend default
    expect(typed.typeAtPrompt.mock.calls[0]![1]).toMatchObject({ id: '@3' });
    expect(h.select).toHaveBeenLastCalledWith('@3');
  });

  it('"New terminal" for an agent opens in THAT agent\'s directory, not the launching tab\'s', async () => {
    useHarnessStore.getState().addTab('p1', { agentId: 'a2', title: 'Other', harness: 'codex', sessionId: null, cwd: '/repo/agent-dir' }, false);
    h.currentDir.mockResolvedValue('/elsewhere'); // the showing terminal tab is somewhere else
    h.termCreate.mockImplementation(async () => {
      h.ids = [...h.ids, '@3'];
      setTimeout(() => h.listeners.forEach((l) => l()), 60);
      return null;
    });
    render(<TerminalWorkspace />);
    expect(host().agentDirectory('a2')).toBe('/repo/agent-dir');
    expect(host().agentDirectory('a1')).toBeNull(); // opened without a directory: unknown, never invented
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      await host().typeInTerminal('new', 'make test', { agentId: 'a2' });
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(h.termCreate).toHaveBeenCalledWith('/repo/agent-dir');
    await new Promise((r) => setTimeout(r, 100)); // let the tab selection's own frame callbacks run inside this test
  });

  it('a project switch while the new terminal opens leaves it open but says so: nothing typed, no tab picked on the new project', async () => {
    h.termCreate.mockImplementation(async () => {
      // The user switches project right after the create call, before the new tab is listed.
      useProjectsStore.setState({
        activeId: 'p2',
        projects: [
          { id: 'p1', connection: { kind: 'local', rootPath: '/repo' } },
          { id: 'p2', connection: { kind: 'local', rootPath: '/other' } },
        ] as never,
      });
      return null;
    });
    render(<TerminalWorkspace />);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    let result;
    try {
      result = await host().typeInTerminal('new', 'ls');
      // The NEW project's own tabs (ids the old project never had) must not be mistaken for the created one.
      h.ids = ['@8', '@9'];
      h.listeners.forEach((l) => l());
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(!result.ok && result.message).toMatch(/switched projects/);
    expect(typed.typeAtPrompt).not.toHaveBeenCalled();
    expect(h.select).not.toHaveBeenCalled();
  });

  it('a project switch before the pane needs showing: the reveal selects nothing on the project now showing', async () => {
    let reveal!: () => void;
    let finish!: () => void;
    typed.typeAtPrompt.mockImplementation((_p, _k, _t, r: () => void) => {
      reveal = r;
      return new Promise((res) => (finish = () => res({ ok: true })));
    });
    render(<TerminalWorkspace />);
    const sending = host().typeInTerminal({ tabId: T('@2') }, 'ls');
    await act(async () => {
      useProjectsStore.setState({
        activeId: 'p2',
        projects: [
          { id: 'p1', connection: { kind: 'local', rootPath: '/repo' } },
          { id: 'p2', connection: { kind: 'local', rootPath: '/other' } },
        ] as never,
      });
    });
    reveal();
    await act(async () => {
      finish();
      await sending;
    });
    expect(h.select).not.toHaveBeenCalled();
  });

  it('"New terminal" that never appears is reported, and nothing is typed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<TerminalWorkspace />);
      const pending = host().typeInTerminal('new', 'ls');
      await act(() => vi.advanceTimersByTimeAsync(4500));
      expect(await pending).toMatchObject({ ok: false, reason: 'failed' });
      expect(typed.typeAtPrompt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a project switch while typing does not select or focus anything on the project now showing', async () => {
    let finish!: () => void;
    typed.typeAtPrompt.mockReturnValue(new Promise((r) => (finish = () => r({ ok: true }))));
    render(<TerminalWorkspace />);
    const sending = host().typeInTerminal({ tabId: T('@2') }, 'ls');
    await act(async () => {
      useProjectsStore.setState({
        activeId: 'p2',
        projects: [
          { id: 'p1', connection: { kind: 'local', rootPath: '/repo' } },
          { id: 'p2', connection: { kind: 'local', rootPath: '/other' } },
        ] as never,
      });
    });
    await act(async () => {
      finish();
      await sending;
    });
    expect(h.select).not.toHaveBeenCalled();
  });

  it('with the terminal backend not loaded the tabs are not offered, and typing reports the tab gone', async () => {
    h.auth = false;
    render(<TerminalWorkspace />);
    expect(host().terminalTabs()).toEqual([]);
    const result = await act(() => host().typeInTerminal({ tabId: T('@2') }, 'ls'));
    expect(result).toMatchObject({ ok: false, reason: 'tab-gone' });
    expect(typed.typeAtPrompt).not.toHaveBeenCalled();
  });
});

describe('hand-off host: selection into a composer (UT9)', () => {
  it('appends the block to the chosen tab\'s draft (never sent), activates the tab and puts the caret at the end of its composer', async () => {
    useDraftStore.getState().set('p1', 'a1', 'Why does this fail?');
    render(<TerminalWorkspace />);
    const result = await act(() => host().attachToAgent({ agentId: 'a1' }, 'Terminal output from "T0":\n```\nboom\n```\n\n'));
    expect(result).toEqual({ ok: true });
    expect(useDraftStore.getState().byKey['p1 a1']).toBe(
      'Why does this fail?\n\nTerminal output from "T0":\n```\nboom\n```\n\n',
    );
    expect(screen.getByLabelText('draft a1').getAttribute('data-active')).toBe('true');
    const box = screen.getByLabelText('draft a1') as HTMLTextAreaElement;
    box.value = 'x'.repeat(30);
    await waitFor(() => expect(box).toHaveFocus());
    await waitFor(() => expect(box.selectionStart).toBe(30));
  });

  it('reaches a tab that is not showing: the draft is written to the store whether or not its body is the visible one', async () => {
    render(<TerminalWorkspace />);
    expect(screen.getByLabelText('draft a1').parentElement!.className).toContain('hidden');
    await act(() => host().attachToAgent({ agentId: 'a1' }, 'block'));
    expect(useDraftStore.getState().byKey['p1 a1']).toBe('block');
  });

  it('an agent tab closed in the meantime is reported gone and no draft is written', async () => {
    render(<TerminalWorkspace />);
    act(() => useHarnessStore.getState().removeTab('p1', 'a1'));
    const result = await act(() => host().attachToAgent({ agentId: 'a1' }, 'block'));
    expect(result).toMatchObject({ ok: false, reason: 'tab-gone' });
    expect(useDraftStore.getState().byKey).toEqual({});
  });

  it('a pending tab (no composer yet) is not offered as a target', async () => {
    render(<TerminalWorkspace />);
    act(() =>
      useHarnessStore
        .getState()
        .addTab('p1', { agentId: 'pending-1', title: 'Claude', harness: 'claude', sessionId: null, pending: { cwd: '/repo', phase: 'asking' } }, false),
    );
    expect(host().agentTabs().map((t) => t.agentId)).toEqual(['a1']);
  });

  it('a new session goes through the pending/consent flow: the tab opens at once asking for consent, no host starts, and the draft waits on it', async () => {
    h.consentCheck.mockResolvedValue({ consented: false, path: '/repo' });
    render(<TerminalWorkspace />);
    const result = await act(() => host().attachToAgent({ newHarness: 'codex' }, 'block'));
    expect(result).toEqual({ ok: true });
    const pending = useHarnessStore.getState().byProject.p1!.tabs.find((t) => t.pending)!;
    expect(pending.harness).toBe('codex');
    expect(useDraftStore.getState().byKey[`p1 ${pending.agentId}`]).toBe('block');
    await waitFor(() => expect(screen.getByText('Start this session?')).toBeInTheDocument());
    expect(h.start).not.toHaveBeenCalled();
    expect(h.consentRecord).not.toHaveBeenCalled();
  });

  it('a new session opens in the launching tab\'s directory, the same one the + menu uses', async () => {
    h.currentDir.mockResolvedValue('/repo/x');
    h.consentCheck.mockResolvedValue({ consented: false, path: '/repo/x' });
    render(<TerminalWorkspace />);
    await act(() => host().attachToAgent({ newHarness: 'claude' }, 'block'));
    await waitFor(() => expect(h.consentCheck).toHaveBeenCalledWith('claude', '/repo/x', 'p1'));
  });

  it('a new session in a consented directory starts at once and the draft follows it to the real tab', async () => {
    h.start.mockResolvedValue('a9');
    render(<TerminalWorkspace />);
    await act(() => host().attachToAgent({ newHarness: 'claude' }, 'block'));
    await waitFor(() => expect(useHarnessStore.getState().byProject.p1!.tabs.some((t) => t.agentId === 'a9')).toBe(true));
    expect(useDraftStore.getState().byKey).toEqual({ 'p1 a9': 'block' });
  });

  it('is offered a new session for a remote project too (its host runs it)', () => {
    useProjectsStore.setState({ projects: [{ id: 'p1', connection: { kind: 'remote', remotePath: '/r' } }] as never });
    render(<TerminalWorkspace />);
    expect(host().canStartAgent()).toBe(true);
  });
});

describe('Ask an agent: the chooser is shown by the workspace', () => {
  it('opens for a request of the showing project, attaches the quote to the chosen tab and sends nothing', async () => {
    render(<TerminalWorkspace />);
    act(() => void requestAskAgent('p1', 'error: boom'));
    fireEvent.click(await screen.findByRole('option', { name: /^Fix login/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ask an agent' })).toBeNull());
    // The header names the terminal tab the selection came from (the active one).
    expect(useDraftStore.getState().byKey['p1 a1']).toBe('Terminal output from "T0":\n```\nerror: boom\n```\n\n');
    expect(useAskAgentStore.getState().request).toBeNull();
  });

  it('a request left for another project never opens on this one', () => {
    render(<TerminalWorkspace />);
    act(() => useAskAgentStore.getState().open('p2', 'x', 't'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('a hand-off chooser is modal to the workspace chords', () => {
  const Jump = (): null => {
    useAttentionJumpShortcut();
    return null;
  };

  it('tab cycling and the attention jump do not act while the chooser is open; Escape and Tab still belong to the dialog', async () => {
    render(
      <>
        <Jump />
        <TerminalWorkspace />
      </>,
    );
    act(() => void requestAskAgent('p1', 'boom'));
    const option = await screen.findByRole('option', { name: /^Fix login/ });
    // ⌘⇧] / Ctrl+Shift+] from inside the dialog must not cycle the tabs behind it.
    fireEvent.keyDown(option, { code: 'BracketRight', key: '}', ctrlKey: true, shiftKey: true });
    expect(h.select).not.toHaveBeenCalled();
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active ?? null).not.toBe('agent:a1');
    // The jump chord is ignored too.
    fireEvent.keyDown(option, { key: 'J', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(document.body, { key: 'J', ctrlKey: true, shiftKey: true });
    expect(jump.jumpToNextNeedingYou).not.toHaveBeenCalled();
    // The dialog's own keys still work: Tab stays inside it, Escape closes it.
    expect(screen.getByRole('dialog', { name: 'Ask an agent' })).toBeInTheDocument();
    fireEvent.keyDown(option, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Ask an agent' })).toBeNull());
    // With the dialog gone both chords work again.
    fireEvent.keyDown(document.body, { key: 'J', ctrlKey: true, shiftKey: true });
    expect(jump.jumpToNextNeedingYou).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByTestId('terminal-body'), { code: 'BracketRight', key: '}', ctrlKey: true, shiftKey: true });
    expect(h.select).toHaveBeenCalled();
  });
});

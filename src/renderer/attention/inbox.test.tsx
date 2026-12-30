// @vitest-environment jsdom
/**
 * The attention inbox in the renderer (docs/TEST_PLAN.md "Host and Project Model Scenarios"): the top-bar button and
 * popover, the project tabs' marks, the list's sections and actions, the coverage line, the jump (row and chord) and
 * the ⇧⌘A chord. Main's ledger is stubbed: the store is fed snapshots as main would push them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { InboxSnapshot } from '@shared/agent/inbox';

const api = vi.hoisted(() => {
  const fake = {
    attention: {
      list: vi.fn(),
      dismiss: vi.fn(),
      clearFinished: vi.fn(),
      markSeen: vi.fn(),
      setVisible: vi.fn(),
    },
    projects: { connect: vi.fn(), activate: vi.fn() },
    windows: { create: vi.fn() },
    events: { onAttention: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { useAttentionStore } from '../agent/attentionStore';
import { initInboxSync, loadInbox, resetInboxForTest, useInboxStore } from '../agent/inboxStore';
import { inboxItem, setInbox } from '../testing/inboxFixtures';
import { registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { jumpToNextNeedingYou, goToInboxItem } from '../workspace/attentionJump';
import { useAttentionJumpShortcut } from '../workspace/useAttentionJumpShortcut';
import { useJumpCueStore } from './jumpCueStore';
import { AttentionButton, popoverPlace } from './AttentionButton';
import { AttentionPanel } from './AttentionPanel';
import { resetInboxOpenForTest, useInboxOpenStore } from './inboxOpenStore';
import { useInboxShortcut } from './useInboxShortcut';
import { initAttentionVisibility } from './attentionVisibility';
import { ProjectTabs } from '../shell/ProjectTabs';
import { addStubPanel, mountDockview, watchActivation } from '../testing/dockviewHarness';
import { PanelIds } from '../workspace/panelIds';
import { useHostsStore } from '../hosts/hostsStore';
import type { HostInfo } from '@shared/hosts';
import { TooltipProvider } from '../ui';

const project = (id: string, label: string, host?: string): ProjectInfo =>
  (host
    ? { id, label, kind: 'remote', connection: { kind: 'remote', host, user: 'u', remotePath: `/srv/${id}` } }
    : { id, label, kind: 'local', connection: { kind: 'local', rootPath: `/repo/${id}` } }) as unknown as ProjectInfo;

const activate = vi.fn(async (id: string) => {
  useProjectsStore.setState({ activeId: id });
});

beforeEach(() => {
  for (const fn of Object.values(api.attention)) fn.mockReset().mockResolvedValue(undefined);
  api.attention.dismiss.mockResolvedValue({ dismissed: true });
  api.projects.connect.mockReset().mockResolvedValue(undefined);
  api.windows.create.mockReset().mockResolvedValue({ ok: true });
  api.events.onAttention.mockReset().mockReturnValue(() => {});
  activate.mockClear();
  useProjectsStore.setState({
    projects: [project('p1', 'billing'), project('p2', 'search', 'build-box'), project('p3', 'infra', 'build-box')],
    activeId: 'p1',
    activate,
  } as never);
  useAttentionStore.setState({ byProject: {} });
  useWorkspaceTabsStore.setState({ byProject: {} });
  resetInboxForTest();
  resetInboxOpenForTest();
  resetUnifiedSelectForTest();
  useJumpCueStore.setState({ text: null, seq: 0 });
});
afterEach(() => {
  cleanup();
  document.querySelectorAll('[data-test-dialog]').forEach((el) => el.remove());
});

const openPopover = (): HTMLElement => {
  fireEvent.click(screen.getByRole('button', { name: /^Attention/ }));
  return screen.getByRole('dialog', { name: 'Attention' });
};

describe('the Attention button and the project tabs (T21)', () => {
  it('counts windows that need the user across projects; problems and finished items only light the unseen dot', () => {
    render(<AttentionButton />);
    const button = screen.getByRole('button', { name: /^Attention/ });
    expect(button).toHaveAccessibleName('Attention');
    setInbox([
      inboxItem({ projectId: 'p1', agentId: 'a' }),
      inboxItem({ projectId: 'p2', agentId: 'b' }),
      inboxItem({ projectId: 'p3', agentId: 'c', kind: 'finished' }),
    ]);
    expect(button).toHaveAccessibleName('Attention, 2 windows need you, unseen items');
    expect(button).toHaveAttribute('data-need-count', '2');
    expect(button.querySelector('[data-attention-unseen]')).not.toBeNull();
    // The request in p2 was answered: main drops the need.
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' }), inboxItem({ projectId: 'p3', agentId: 'c', kind: 'finished', seen: true })]);
    expect(button).toHaveAccessibleName('Attention, 1 window needs you');
    expect(button.querySelector('[data-attention-unseen]')).toBeNull();
  });

  it('a project tab shows its own need count and unseen dot', () => {
    render(
      <TooltipProvider>
        <ProjectTabs />
      </TooltipProvider>,
    );
    setInbox([
      inboxItem({ projectId: 'p1', agentId: 'a' }),
      inboxItem({ projectId: 'p1', agentId: 'b' }),
      inboxItem({ projectId: 'p3', agentId: 'c', kind: 'problem' }),
    ]);
    const marks = (id: string) => document.querySelector(`[data-project-attention="${id}"]`);
    expect(marks('p1')?.querySelector('[data-project-need-count]')).toHaveTextContent('2 need you');
    expect(marks('p1')?.querySelector('[data-project-unseen]')).toBeNull();
    expect(marks('p2')).toBeNull();
    expect(marks('p3')?.querySelector('[data-project-need-count]')).toBeNull();
    expect(marks('p3')?.querySelector('[data-project-unseen]')).not.toBeNull();
    // The top bar's button is there too, with the total.
    expect(screen.getByRole('button', { name: /^Attention, 2 windows need you/ })).toBeInTheDocument();
  });
});

describe('the popover placement', () => {
  it('sits under the button, right-aligned with it, and never leaves the window', () => {
    expect(popoverPlace({ right: 1100, bottom: 30 }, 1280)).toEqual({ top: 36, right: 180, width: 520 });
    // A button near the left of a narrow window: moved right so its left edge stays 8px in.
    const narrow = popoverPlace({ right: 400, bottom: 30 }, 600);
    expect(narrow.width).toBe(520);
    expect(600 - narrow.right - narrow.width).toBe(8);
    // Narrower than the popover: it shrinks to the window less the margins.
    expect(popoverPlace({ right: 300, bottom: 30 }, 320)).toEqual({ top: 36, right: 8, width: 304 });
  });
});

describe('the inbox list (T21, T22)', () => {
  const fill = (): void => {
    setInbox([
      inboxItem({ projectId: 'p2', agentId: 'late', since: 3_000, title: 'Edit 3 files' }),
      inboxItem({ projectId: 'p1', agentId: 'early', since: 1_000, title: 'Run command: npm test', reason: 'question' }),
      inboxItem({ projectId: 'p1', agentId: 'gone', kind: 'problem', since: 2_000, title: 'The session ended' }),
      inboxItem({ projectId: 'p2', agentId: 'old', kind: 'finished', since: 1_500 }),
      inboxItem({ projectId: 'p1', agentId: 'new', kind: 'finished', since: 2_500 }),
    ]);
  };

  it('opens as a non-modal dialog, marks items seen, and lists needs oldest first, then problems, then finished newest first', () => {
    render(<AttentionButton />);
    fill();
    const pop = openPopover();
    expect(pop).not.toHaveAttribute('data-state');
    expect(api.attention.markSeen).toHaveBeenCalledTimes(1);
    const sections = [...pop.querySelectorAll('[data-inbox-section]')].map((s) => s.getAttribute('data-inbox-section'));
    expect(sections).toEqual(['Needs you', 'Problems', 'Finished']);
    const rows = [...pop.querySelectorAll('[data-inbox-row]')].map((r) => r.getAttribute('data-inbox-row'));
    expect(rows).toEqual(['need:p1 early', 'need:p2 late', 'problem:gone', 'finished:new', 'finished:old']);
    // The first row has focus; its name says what, where and on which host.
    expect(document.activeElement).toBe(pop.querySelector('[data-inbox-row="need:p1 early"]'));
    expect(screen.getByRole('button', { name: /^Question: Run command: npm test, billing, Claude, host local, / })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approval: Edit 3 files, search, Claude, host build-box, / })).toBeInTheDocument();
  });

  it('a need cannot be dismissed; a problem or finished item can, by its button or Delete', () => {
    render(<AttentionButton />);
    fill();
    const pop = openPopover();
    expect(pop.querySelector('[data-inbox-dismiss^="need:"]')).toBeNull();
    fireEvent.click(pop.querySelector('[data-inbox-dismiss="problem:gone"]')!);
    expect(api.attention.dismiss).toHaveBeenLastCalledWith('problem:gone');
    // Delete on a need does nothing; on a finished row it dismisses.
    fireEvent.keyDown(pop.querySelector('[data-inbox-row="need:p1 early"]')!, { key: 'Delete' });
    expect(api.attention.dismiss).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(pop.querySelector('[data-inbox-row="finished:new"]')!, { key: 'Delete' });
    expect(api.attention.dismiss).toHaveBeenLastCalledWith('finished:new');
  });

  it('Up and Down move across sections; Esc closes and gives focus back', () => {
    render(
      <>
        <button type="button">elsewhere</button>
        <AttentionButton />
      </>,
    );
    fill();
    const trigger = screen.getByRole('button', { name: /^Attention/ });
    trigger.focus();
    const pop = openPopover();
    const row = (id: string) => pop.querySelector<HTMLElement>(`[data-inbox-row="${id}"]`)!;
    fireEvent.keyDown(row('need:p1 early'), { key: 'ArrowDown' });
    expect(row('need:p2 late')).toHaveFocus();
    fireEvent.keyDown(row('need:p2 late'), { key: 'ArrowDown' });
    expect(row('problem:gone')).toHaveFocus();
    fireEvent.keyDown(row('problem:gone'), { key: 'ArrowUp' });
    expect(row('need:p2 late')).toHaveFocus();
    fireEvent.keyDown(row('need:p2 late'), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Attention' })).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('the popover does not keep the keyboard in the list: a focused row that leaves drops it to the page', () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' }), inboxItem({ projectId: 'p2', agentId: 'b' })]);
    render(<AttentionButton />);
    const pop = openPopover();
    fireEvent.click(within(pop).getByRole('button', { name: 'This project only' }));
    const row = pop.querySelector<HTMLElement>('[data-inbox-project="p1"]')!;
    act(() => row.focus());
    expect(row).toHaveFocus();
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    expect(pop.querySelector('[data-inbox-project="p1"]')).toBeNull();
    const root = pop.querySelector<HTMLElement>('[data-inbox-surface="popover"]')!;
    // The popover's root is not a focus target (only the docked panel's is), so the keeper has nowhere to send it.
    expect(root).not.toHaveAttribute('tabindex');
    expect(root).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it('"This project only" filters the list; "Clear finished" clears the scope shown', () => {
    render(<AttentionButton />);
    fill();
    const pop = openPopover();
    fireEvent.click(within(pop).getByRole('button', { name: 'Clear finished' }));
    expect(api.attention.clearFinished).toHaveBeenLastCalledWith(null);
    const only = within(pop).getByRole('button', { name: 'This project only' });
    fireEvent.click(only);
    expect(only).toHaveAttribute('aria-pressed', 'true');
    const rows = [...pop.querySelectorAll('[data-inbox-row]')].map((r) => r.getAttribute('data-inbox-row'));
    expect(rows).toEqual(['need:p1 early', 'problem:gone', 'finished:new']);
    fireEvent.click(within(pop).getByRole('button', { name: 'Clear finished' }));
    expect(api.attention.clearFinished).toHaveBeenLastCalledWith('p1');
  });

  it('the empty state counts the sessions it can see, or says what will appear', () => {
    render(<AttentionPanel />);
    setInbox([]);
    expect(screen.getByText('Nothing needs you.')).toBeInTheDocument();
    expect(screen.getByText('Agent windows that ask for approval or finish while you are elsewhere appear here.')).toBeInTheDocument();
    const att = { pending: 0, title: null, rev: 1, link: 'attached' as const };
    act(() => {
      useAttentionStore.getState().apply('p1', 'a', { ...att, state: 'running' });
      useAttentionStore.getState().apply('p2', 'b', { ...att, state: 'idle' });
      useAttentionStore.getState().apply('p2', 'c', { ...att, state: 'ended' });
    });
    expect(screen.getByText('All 2 agent sessions are idle or working.')).toBeInTheDocument();
  });

  it('shows loading before the first snapshot, and an error with Retry when it cannot be read', async () => {
    render(<AttentionPanel />);
    expect(screen.getByText('Checking agent sessions…')).toBeInTheDocument();
    api.attention.list.mockRejectedValueOnce(new Error('main is busy'));
    await act(async () => {
      await loadInbox();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not read the attention inbox');
    const snap: InboxSnapshot = { rev: 4, items: [], uncovered: [] };
    api.attention.list.mockResolvedValueOnce(snap);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('Nothing needs you.')).toBeInTheDocument());
  });

  it('follows main: initInboxSync reads the snapshot and folds pushes, ignoring an older one', async () => {
    let push: ((s: InboxSnapshot) => void) | null = null;
    api.events.onAttention.mockImplementation((fn: (s: InboxSnapshot) => void) => {
      push = fn;
      return () => {};
    });
    api.attention.list.mockResolvedValue({ rev: 5, items: [inboxItem({ projectId: 'p1', agentId: 'a' })], uncovered: [] });
    const off = initInboxSync();
    await waitFor(() => expect(useInboxStore.getState().items).toHaveLength(1));
    act(() => push!({ rev: 4, items: [], uncovered: [] }));
    expect(useInboxStore.getState().items).toHaveLength(1);
    act(() => push!({ rev: 6, items: [], uncovered: [] }));
    expect(useInboxStore.getState().items).toHaveLength(0);
    off();
  });
});

describe('an agent on another host than the project folder (labels)', () => {
  it('the row names the host main places the agent on, never the project folder host', () => {
    render(<AttentionButton />);
    // p1's folder is on this computer; its agent runs on host-b.
    setInbox([
      inboxItem({ projectId: 'p1', agentId: 'away', host: 'host-b' }),
      inboxItem({ projectId: 'p1', agentId: 'here', host: null }),
    ]);
    const pop = openPopover();
    const rows = [...pop.querySelectorAll<HTMLElement>('[data-inbox-row]')];
    const tags = rows.map((r) => r.querySelector('[data-host-tag]')?.textContent);
    expect(tags).toEqual(['host-b', 'local']);
    expect(rows[0]!.getAttribute('aria-label')).toContain('host host-b');
    expect(rows[0]!.getAttribute('aria-label')).not.toContain('host local');
  });
});

describe('coverage (T23)', () => {
  it('a presence on another host than the project folder is connected through its own Reconnect', async () => {
    render(<AttentionButton />);
    setInbox([], [{ projectId: 'p1', label: 'billing', host: 'host-b', hostId: 'h-b', agents: 1, state: 'disconnected' }]);
    const line = openPopover().querySelector('[data-inbox-coverage="host-b"]')!;
    expect(line).toHaveTextContent('host-b is not connected: its agents are not listed.');
    fireEvent.click(within(line as HTMLElement).getByRole('button', { name: 'Connect host-b' }));
    await waitFor(() => expect(api.windows.create).toHaveBeenCalledTimes(1));
    expect(api.windows.create.mock.calls[0]![0]).toMatchObject({ projectId: 'p1', hostId: 'h-b', connectOnly: true });
    expect(api.projects.connect).not.toHaveBeenCalled();
  });

  it('names each host that is not connected once, and Connect connects the projects with agents there', () => {
    render(<AttentionButton />);
    setInbox(
      [inboxItem({ projectId: 'p1', agentId: 'a' })],
      [
        { projectId: 'p2', label: 'search', host: 'build-box', agents: 2, state: 'disconnected' },
        { projectId: 'p3', label: 'infra', host: 'build-box', agents: 1, state: 'failed' },
      ],
    );
    const pop = openPopover();
    const line = pop.querySelector('[data-inbox-coverage="build-box"]')!;
    expect(line).toHaveTextContent('build-box is not connected: its agents are not listed.');
    fireEvent.click(within(line as HTMLElement).getByRole('button', { name: 'Connect build-box' }));
    expect(api.projects.connect.mock.calls).toEqual([['p2'], ['p3']]);
    expect(activate).not.toHaveBeenCalled();
  });

  it('a Connect that fails says why on the line and offers Try again', async () => {
    api.projects.connect.mockImplementation(async (id: string) => {
      if (id === 'p3') throw new Error('Permission denied (publickey)');
    });
    render(<AttentionPanel />);
    setInbox(
      [],
      [
        { projectId: 'p2', label: 'search', host: 'build-box', agents: 2, state: 'disconnected' },
        { projectId: 'p3', label: 'infra', host: 'build-box', agents: 1, state: 'failed' },
      ],
    );
    fireEvent.click(screen.getByRole('button', { name: 'Connect build-box' }));
    expect(screen.getByRole('button', { name: 'Connecting…' })).toBeDisabled();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not connect: infra: Permission denied (publickey)');
    const retry = screen.getByRole('button', { name: 'Try again' });
    api.projects.connect.mockResolvedValue(undefined);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(api.projects.connect).toHaveBeenCalledTimes(4);
  });

  it('shows the coverage line in the empty state too, so an empty list never reads as complete', () => {
    render(<AttentionPanel />);
    setInbox([], [{ projectId: 'p2', label: 'search', host: 'build-box', agents: 2, state: 'connecting' }]);
    expect(screen.getByText('Nothing needs you.')).toBeInTheDocument();
    expect(document.querySelector('[data-inbox-coverage="build-box"]')).toHaveTextContent('build-box is not connected');
    expect(screen.getByRole('button', { name: 'Connecting…' })).toBeDisabled();
  });
});

describe('coverage follows the host status, not a project status', () => {
  const host = (over: Partial<HostInfo>): HostInfo =>
    ({ hostId: 'h-bb', kind: 'remote', name: 'builder', state: 'connected', projectIds: ['p2', 'p3'], ...over }) as HostInfo;
  const uncovered: InboxSnapshot['uncovered'] = [
    { projectId: 'p2', label: 'search', host: 'build-box', agents: 2, state: 'disconnected' },
    { projectId: 'p1', label: 'billing', host: 'build-box', hostId: 'h-bb', agents: 1, state: 'disconnected' },
  ];
  const lines = (): string[] => [...document.querySelectorAll('[data-inbox-coverage]')].map((l) => l.textContent ?? '');
  afterEach(() => useHostsStore.setState({ hosts: [] }));

  it('says nothing about a disconnected project on a connected host, or on this computer', () => {
    useHostsStore.setState({ hosts: [host({}), host({ hostId: 'local', kind: 'local', name: 'This computer', projectIds: ['p4'] })] });
    render(<AttentionPanel />);
    setInbox([], [...uncovered, { projectId: 'p4', label: 'notes', host: 'local', agents: 1, state: 'disconnected' }]);
    expect(lines()).toEqual([]);
  });

  it('shows one line under the Hosts list name while the host is down, and drops it when the host connects', () => {
    useHostsStore.setState({ hosts: [host({ state: 'disconnected' })] });
    render(<AttentionPanel />);
    setInbox([], uncovered);
    expect(lines()).toEqual(['builder is not connected: its agents are not listed.Connect builder']);
    act(() => useHostsStore.setState({ hosts: [host({})] }));
    expect(lines()).toEqual([]);
  });
});

describe('the jump (T24)', () => {
  it('activating a row of another project switches to it, selects the window, asks for the request card, and says where it went', () => {
    const select = vi.fn();
    render(<AttentionButton />);
    setInbox([inboxItem({ projectId: 'p2', agentId: 'b', name: 'tune ranking' })]);
    const pop = openPopover();
    fireEvent.click(pop.querySelector('[data-inbox-row="need:p2 b"]')!);
    expect(activate).toHaveBeenCalledWith('p2');
    expect(screen.queryByRole('dialog', { name: 'Attention' })).toBeNull();
    expect(useJumpCueStore.getState().text).toBe('Went to tune ranking in search');
    // The strip of p2 mounts after the switch and takes the held selection.
    registerUnifiedSelect('p2', { select, order: () => ['agent:b'], activeId: () => null });
    expect(select).toHaveBeenCalledWith('agent:b', { focusRequest: true });
  });

  it('the dock panel stays open after a jump', () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['agent:a'], activeId: () => null });
    render(<AttentionPanel />);
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a', kind: 'finished' })]);
    fireEvent.click(document.querySelector('[data-inbox-row="finished:a"]')!);
    expect(document.querySelector('[data-attention-panel]')).not.toBeNull();
    // A finished item has no request to focus: a plain select.
    expect(select).toHaveBeenCalledWith('agent:a');
  });

  it('the chord goes to the next need in the active project first, then the oldest elsewhere', () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['term:x', 'agent:a'], activeId: () => 'term:x' });
    act(() =>
      useAttentionStore.getState().apply('p1', 'a', { state: 'needs-you', pending: 1, title: null, rev: 1, link: 'attached' }),
    );
    setInbox([
      inboxItem({ projectId: 'p3', agentId: 'oldest', since: 100 }),
      inboxItem({ projectId: 'p2', agentId: 'newer', since: 900 }),
      inboxItem({ projectId: 'p1', agentId: 'a', since: 5_000 }),
    ]);
    expect(jumpToNextNeedingYou()).toBe('jumped');
    expect(select).toHaveBeenLastCalledWith('agent:a', { focusRequest: true });
    expect(activate).not.toHaveBeenCalled();
    expect(useJumpCueStore.getState().text).toBeNull();
    // Answered here; the next press crosses to the longest-waiting one elsewhere and says so.
    act(() =>
      useAttentionStore.getState().apply('p1', 'a', { state: 'idle', pending: 0, title: null, rev: 2, link: 'attached' }),
    );
    setInbox([inboxItem({ projectId: 'p3', agentId: 'oldest', since: 100 }), inboxItem({ projectId: 'p2', agentId: 'newer', since: 900 })]);
    expect(jumpToNextNeedingYou()).toBe('jumped');
    expect(activate).toHaveBeenCalledWith('p3');
    expect(useJumpCueStore.getState().text).toBe('Went to Claude in infra');
  });

  it('with nothing waiting anywhere the chord does nothing', () => {
    registerUnifiedSelect('p1', { select: vi.fn(), order: () => ['term:x'], activeId: () => 'term:x' });
    setInbox([inboxItem({ projectId: 'p2', agentId: 'f', kind: 'finished' })]);
    expect(jumpToNextNeedingYou()).toBe('none');
    expect(activate).not.toHaveBeenCalled();
  });

  it('a jump in the real Dockview activates no dock panel: the docked inbox stays the active panel', async () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['agent:a'], activeId: () => null });
    const dock = await mountDockview((a) => {
      addStubPanel(a, PanelIds.terminal);
      addStubPanel(a, PanelIds.changes, { referencePanel: PanelIds.terminal, direction: 'right' });
      addStubPanel(a, PanelIds.attention, { referencePanel: PanelIds.changes, direction: 'below' });
    });
    expect(dock.activePanel?.id).toBe(PanelIds.attention);
    const activation = watchActivation(dock);
    act(() => goToInboxItem({ kind: 'need', projectId: 'p1', agentId: 'a', name: null, harness: 'claude' }));
    expect(select).toHaveBeenCalledWith('agent:a', { focusRequest: true });
    expect(activation.events).toEqual([]);
    expect(dock.activePanel?.id).toBe(PanelIds.attention);
  });
});

function Chords(): JSX.Element {
  useInboxShortcut();
  useAttentionJumpShortcut();
  return (
    <>
      <input aria-label="rename" />
      <textarea aria-label="composer" />
      <AttentionButton />
    </>
  );
}
const key = (init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
};
// jsdom's navigator.platform is empty, so "primary" is Ctrl here.
const inboxChord = { key: 'A', ctrlKey: true, shiftKey: true };

describe('the ⇧⌘A chord (T27)', () => {
  it('opens and closes the inbox from a terminal or agent body, before the focused element sees it', () => {
    render(<Chords />);
    const composer = screen.getByLabelText('composer');
    composer.focus();
    const seen = vi.fn();
    composer.addEventListener('keydown', seen);
    const e = key(inboxChord, composer);
    expect(e.defaultPrevented).toBe(true);
    expect(seen).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Attention' })).toBeInTheDocument();
    // The popover is not modal: the chord closes it again, and focus goes back to the body.
    key(inboxChord, document.activeElement!);
    expect(screen.queryByRole('dialog', { name: 'Attention' })).toBeNull();
    expect(composer).toHaveFocus();
  });

  it('the jump chord still works while the popover is open', () => {
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['agent:a'], activeId: () => null });
    act(() =>
      useAttentionStore.getState().apply('p1', 'a', { state: 'needs-you', pending: 1, title: null, rev: 1, link: 'attached' }),
    );
    render(<Chords />);
    key(inboxChord);
    expect(useInboxOpenStore.getState().open).toBe(true);
    key({ key: 'J', ctrlKey: true, shiftKey: true }, document.activeElement!);
    expect(select).toHaveBeenCalledWith('agent:a', { focusRequest: true });
  });

  it('is ignored in a text input, while a modal dialog is open, on key repeat and with other modifiers', () => {
    render(<Chords />);
    key(inboxChord, screen.getByLabelText('rename'));
    key({ ...inboxChord, repeat: true });
    key({ ...inboxChord, altKey: true });
    key({ key: 'a', ctrlKey: true });
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('data-state', 'open');
    modal.setAttribute('data-test-dialog', '');
    document.body.appendChild(modal);
    key(inboxChord);
    expect(useInboxOpenStore.getState().open).toBe(false);
  });
});

describe('the visible window reported to main', () => {
  it('reports the active project and its active agent tab, once per change, by explicit ids', () => {
    useWorkspaceTabsStore.setState({ byProject: { p1: { order: ['term:x', 'agent:a1'], active: 'term:x' } } });
    const off = initAttentionVisibility();
    expect(api.attention.setVisible).toHaveBeenLastCalledWith('p1', null);
    act(() => useWorkspaceTabsStore.setState({ byProject: { p1: { order: ['term:x', 'agent:a1'], active: 'agent:a1' } } }));
    expect(api.attention.setVisible).toHaveBeenLastCalledWith('p1', 'a1');
    act(() => useProjectsStore.setState({ projects: useProjectsStore.getState().projects }));
    expect(api.attention.setVisible).toHaveBeenCalledTimes(2);
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    expect(api.attention.setVisible).toHaveBeenLastCalledWith('p2', null);
    off();
  });
});

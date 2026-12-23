// @vitest-environment jsdom
/**
 * Go to (⇧⌘P; step 4, P4.6): the chord, the rows (windows of every project, then projects), typing to filter, the
 * keyboard (↑/↓, Enter, Esc), and the jump: a window through the strip's own select (the keyboard goes to its body,
 * never back to where it was), a project after the dialog gave the keyboard back (so the switch's automatic restore
 * keeps it in the All projects area when it was there).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { useAttentionStore } from '../agent/attentionStore';
import { useHarnessStore } from '../agent/harnessStore';
import { useJumpCueStore } from '../attention/jumpCueStore';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { registerUnifiedSelect, resetUnifiedSelectForTest, type UnifiedTabSummary } from '../workspace/unifiedTabNav';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { matchGoToShortcut } from '../workspace/tabShortcuts';
import { GoToPalette } from './GoToPalette';
import { filterGoTo, goTo, goToRows, type GoToRow } from './goToModel';
import { useToastStore } from '../ui/Toast';
import { useGoToShortcut, useGoToStore } from './useGoTo';

const navigate = vi.fn();
const select = vi.fn();

function mountP1(tabs: UnifiedTabSummary[]): () => void {
  return registerUnifiedSelect('p1', {
    select,
    order: () => tabs.map((t) => t.id),
    activeId: () => tabs[0]?.id ?? null,
    tabs: () => tabs,
  });
}

function Harness(): JSX.Element {
  useGoToShortcut();
  return (
    <>
      <button type="button">elsewhere</button>
      <div data-global-area>
        <button type="button">docked row</button>
      </div>
      <input aria-label="rename" />
      <GoToPalette />
    </>
  );
}

const flushTimers = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
};
const press = (over: Partial<KeyboardEventInit> = {}, target: EventTarget = window) =>
  fireEvent.keyDown(target, { key: 'P', ctrlKey: true, shiftKey: true, ...over });

beforeEach(() => {
  installFakeLocalStorage();
  resetUnifiedSelectForTest();
  seedProjects([localProject('p1', '/p1'), { ...localProject('p2', '/p2'), label: 'Backend' } as never], 'p1');
  useProjectsStore.setState({ navigate });
  navigate.mockReset().mockResolvedValue(undefined);
  select.mockReset();
  useSessionStore.setState({ statuses: { p1: { state: 'connected' } as never, p2: { state: 'disconnected' } as never } });
  useAttentionStore.setState({ byProject: { p1: { byAgent: { a1: { state: 'needs-you' } as never }, revs: {}, pends: {} } } } as never);
  useHarnessStore.setState({
    byProject: { p2: { tabs: [{ agentId: 'b1', title: 'Fix login', harness: 'codex', sessionId: null }], active: null, loaded: true } },
  } as never);
  useWorkspaceTabsStore.setState({
    byProject: { p2: { order: ['term:mux:e:w7', 'agent:b1', 'agent:pending-3'], active: null } } as never,
  });
  useTerminalTabLabelsStore.setState({ byProject: { p2: { 'term:mux:e:w7': 'deploy' } } });
  useGoToStore.setState({ open: false });
  useJumpCueStore.setState({ text: null, seq: 0 });
  useToastStore.setState({ toasts: [] });
});
afterEach(() => {
  cleanup();
  removeFakeLocalStorage();
});

describe('the Go to chord', () => {
  it('is primary+Shift+P, never repeated, never with Alt or the other modifier', () => {
    const k = (o: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; repeat: boolean }>) => ({
      key: 'P',
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      ...o,
    });
    expect(matchGoToShortcut(k({ metaKey: true }), true)).toBe(true);
    expect(matchGoToShortcut(k({ ctrlKey: true }), false)).toBe(true);
    expect(matchGoToShortcut(k({ ctrlKey: true }), true)).toBe(false);
    expect(matchGoToShortcut(k({ metaKey: true, shiftKey: false }), true)).toBe(false);
    expect(matchGoToShortcut(k({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(matchGoToShortcut(k({ metaKey: true, repeat: true }), true)).toBe(false);
  });

  it('opens Go to from anywhere but a text field', () => {
    render(<Harness />);
    press({}, screen.getByRole('textbox', { name: 'rename' }));
    expect(useGoToStore.getState().open).toBe(false);
    press();
    expect(screen.getByRole('dialog', { name: 'Go to' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Project or window name' })).toHaveFocus();
  });
});

describe('the rows', () => {
  it('lists every window (a shown strip as shown, another project from its saved tabs), then every project', () => {
    const off = mountP1([
      { id: 'term:mux:e:w1', label: 'web', type: 'terminal' },
      { id: 'agent:a1', label: 'Review', type: 'agent', harness: 'claude' },
      { id: 'agent:pending-1', label: 'Starting', type: 'agent', pending: true },
    ]);
    const rows = goToRows();
    expect(rows.map((r) => (r.kind === 'window' ? `${r.projectLabel}/${r.label}` : r.label))).toEqual([
      'p1/web',
      'p1/Review',
      'Backend/deploy',
      'Backend/Fix login',
      'p1',
      'Backend',
    ]);
    const review = rows[1]!;
    expect(review).toMatchObject({ kind: 'window', needsYou: true, harness: 'claude' });
    expect(rows[2]).toMatchObject({ offline: true });
    expect(rows[4]).toMatchObject({ kind: 'project', active: true });
    off();
  });

  it('finds a row by every typed word, in any order and case', () => {
    const rows = goToRows();
    expect(filterGoTo(rows, 'backend DEPLOY').map((r) => r.key)).toEqual([rows.find((r) => r.kind === 'window' && r.label === 'deploy')!.key]);
    expect(filterGoTo(rows, 'codex').map((r) => (r.kind === 'window' ? r.label : r.label))).toEqual(['Fix login']);
    expect(filterGoTo(rows, '   ')).toHaveLength(rows.length);
    expect(filterGoTo(rows, 'nothing-like-this')).toEqual([]);
  });

  it('shows no match with what was typed', () => {
    render(<Harness />);
    act(() => useGoToStore.getState().setOpen(true));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'zzz' } });
    expect(screen.getByRole('status')).toHaveTextContent('No project or window matches “zzz”');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('the keyboard and the jump', () => {
  it('↓/↑ move the highlighted row (wrapping); Enter on a window of another project selects it there', async () => {
    render(<Harness />);
    const before = screen.getByRole('button', { name: 'elsewhere' });
    before.focus();
    press();
    const box = screen.getByRole('combobox');
    const options = () => within(screen.getByRole('listbox')).getAllByRole('option');
    expect(box).toHaveAttribute('aria-activedescendant', options()[0]!.id);
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(box).toHaveAttribute('aria-activedescendant', options().at(-1)!.id);
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(options()[1]).toHaveAttribute('aria-selected', 'true');
    expect(options()[1]).toHaveTextContent('Fix login');
    fireEvent.keyDown(box, { key: 'Enter' });
    await flushTimers();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(navigate).toHaveBeenCalledWith('p2');
    // The keyboard waits for that window's body: it is not given back to where it was.
    expect(before).not.toHaveFocus();
    // The request is held until p2's strip lists the tab, then it is the strip's own select.
    const b = vi.fn();
    registerUnifiedSelect('p2', { select: b, order: () => ['agent:b1'], activeId: () => null });
    expect(b).toHaveBeenCalledWith('agent:b1');
    expect(useJumpCueStore.getState().text).toBe('Went to Fix login in Backend');
  });

  it('a window jump leaves the keyboard where the strip put it, never back where it was', async () => {
    const body = document.createElement('button');
    document.body.appendChild(body);
    select.mockImplementation(() => body.focus());
    const off = mountP1([{ id: 'term:mux:e:w1', label: 'web', type: 'terminal' }]);
    render(<Harness />);
    screen.getByRole('button', { name: 'elsewhere' }).focus();
    press();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'web' } });
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    await flushTimers();
    expect(select).toHaveBeenCalledWith('term:mux:e:w1');
    expect(navigate).not.toHaveBeenCalled();
    expect(body).toHaveFocus();
    body.remove();
    off();
  });

  it('a project jump runs after the keyboard went back, so from the docked list it stays there', async () => {
    let focusAtSwitch: Element | null = null;
    navigate.mockImplementation(async () => {
      focusAtSwitch = document.activeElement;
    });
    render(<Harness />);
    const docked = screen.getByRole('button', { name: 'docked row' });
    docked.focus();
    press();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'backend' } });
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    const project = options.find((o) => o.getAttribute('data-goto-row') === 'project')!;
    fireEvent.click(project);
    await flushTimers();
    expect(navigate).toHaveBeenCalledWith('p2');
    expect(focusAtSwitch).toBe(docked);
    expect(docked).toHaveFocus();
    expect(useJumpCueStore.getState().text).toBe('Went to Backend');
  });

  it('groups the rows: a Windows group and a Projects group, each named, holding its options', () => {
    render(<Harness />);
    act(() => useGoToStore.getState().setOpen(true));
    const list = screen.getByRole('listbox');
    const windows = within(list).getByRole('group', { name: 'Windows' });
    const projects = within(list).getByRole('group', { name: 'Projects' });
    expect(within(windows).getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('deploy'), expect.stringContaining('Fix login')]);
    expect(within(projects).getAllByRole('option')).toHaveLength(2);
  });

  it('a jump to a window the shown strip no longer lists says that tab is gone, and selects nothing', () => {
    const off = mountP1([{ id: 'term:mux:e:w1', label: 'web', type: 'terminal' }]);
    const row = { kind: 'window', key: 'k', projectId: 'p1', tabId: 'term:mux:e:w9', label: 'old', projectLabel: 'p1' } as unknown as GoToRow;
    goTo(row);
    expect(select).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ tone: 'error', message: '“old” could not be shown.', detail: expect.stringMatching(/gone/) });
    off();
  });

  it("a jump held for another project's strip that never lists the tab is dropped with the same toast", () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const row = { kind: 'window', key: 'k', projectId: 'p2', tabId: 'term:mux:e:w9', label: 'old', projectLabel: 'Backend' } as unknown as GoToRow;
      goTo(row);
      expect(useToastStore.getState().toasts).toEqual([]);
      vi.advanceTimersByTime(10_001);
      expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ message: '“old” could not be shown.' });
      // Delivered requests are never told as gone.
      useToastStore.setState({ toasts: [] });
      const b = vi.fn();
      goTo({ ...row, tabId: 'agent:b1' } as GoToRow);
      registerUnifiedSelect('p2', { select: b, order: () => ['agent:b1'], activeId: () => null });
      vi.advanceTimersByTime(10_001);
      expect(b).toHaveBeenCalledWith('agent:b1');
      expect(useToastStore.getState().toasts).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Escape closes without going anywhere', async () => {
    render(<Harness />);
    press();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    await flushTimers();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });
});

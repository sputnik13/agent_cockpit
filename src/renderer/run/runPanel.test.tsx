// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const _api = vi.hoisted(() => {
  const terminal = { write: vi.fn().mockResolvedValue(undefined) };
  const fake = { terminal };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.matchMedia ??= (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  });
  return fake;
});
const reg = vi.hoisted(() => ({ reset: vi.fn().mockResolvedValue(undefined) }));

// The run terminal itself (an XtermView over the terminal registry) is covered by terminal.test.tsx; here it is a
// stand-in that shows which terminal the panel mounts.
vi.mock('../terminal/XtermView', () => ({
  XtermView: (p: { projectId: string; terminalKey: string; kind?: string; visible: boolean; resetToken: number }) => (
    <div
      data-testid="run-terminal"
      data-project={p.projectId}
      data-key={p.terminalKey}
      data-kind={p.kind}
      data-visible={String(p.visible)}
      data-reset={String(p.resetToken)}
    />
  ),
}));
vi.mock('../terminal/terminalRegistry', () => ({ reset: reg.reset }));

import { RunPanel } from './RunPanel';
import { useProjectsStore } from '../providerClient';
import { recentStorageKey, useRunHistoryStore } from './runHistoryStore';
import { useToastStore } from '../ui';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';

const ACTIVE = 'proj-run';

beforeEach(() => {
  useProjectsStore.setState({ activeId: ACTIVE });
  _api.terminal.write.mockClear();
  reg.reset.mockClear();
});
afterEach(() => {
  cleanup();
});

describe('RunPanel run terminal', () => {
  it('mounts the project\'s own run terminal (key run, kind run), shown at once with no starting state', () => {
    render(<RunPanel />);
    const term = screen.getByTestId('run-terminal');
    expect(term).toHaveAttribute('data-project', ACTIVE);
    expect(term).toHaveAttribute('data-key', 'run');
    expect(term).toHaveAttribute('data-kind', 'run');
    expect(term).toHaveAttribute('data-visible', 'true');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Starting the run window/)).toBeNull();
  });

  it('Restart resets the run terminal of this project, then remounts it with a new token', async () => {
    render(<RunPanel />);
    expect(screen.getByTestId('run-terminal')).toHaveAttribute('data-reset', '0');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restart the run terminal' }));
    });
    expect(reg.reset).toHaveBeenCalledWith(ACTIVE, 'run', 'run');
    expect(screen.getByTestId('run-terminal')).toHaveAttribute('data-reset', '1');
  });
});

describe('RunPanel command field, recent commands and state line', () => {
  const setRunCommand = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    // This setup has no usable localStorage, so install a Map-backed fake (as workspaceTabsStore.test.ts does).
    installFakeLocalStorage();
    useRunHistoryStore.setState({ recent: {}, activity: {} });
    useProjectsStore.setState({ setRunCommand } as never);
  });

  it('labels the command field and says what the panel is for until something is run', async () => {
    render(<RunPanel />);
    const field = screen.getByLabelText('Command');
    expect(field).toHaveAttribute('placeholder', 'e.g. npm run dev');
    expect(screen.getByText('Run a command and keep its output here')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'npm test' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    // The command and its newline go to this project's run terminal.
    expect(_api.terminal.write).toHaveBeenCalledWith('run', 'npm test\n', undefined, ACTIVE);
    expect(screen.queryByText('Run a command and keep its output here')).toBeNull();
    // The state line says what Run did and when, never that the command is running or finished.
    const line = screen.getByText(/^Ran$/).closest('[role="status"]')!;
    expect(line).toHaveTextContent(/Ran\s*npm test\s*at \d/);
    expect(line).not.toHaveTextContent(/running|finished|exit/i);
    expect(setRunCommand).toHaveBeenCalledWith(ACTIVE, 'npm test');
    expect(JSON.parse(localStorage.getItem(recentStorageKey(ACTIVE))!)).toEqual(['npm test']);
  });

  it('adds when Stop sent Ctrl-C to the state line', async () => {
    render(<RunPanel />);
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm run dev' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    });
    expect(_api.terminal.write).toHaveBeenLastCalledWith('run', '\x03', undefined, ACTIVE);
    expect(screen.getByText(/Stop \(Ctrl-C\) sent at/)).toBeInTheDocument();
  });

  it('offers recent commands; choosing one fills the field without running it', async () => {
    localStorage.setItem(recentStorageKey(ACTIVE), JSON.stringify(['npm run build', 'npm test']));
    render(<RunPanel />);
    expect(screen.queryByText('Run a command and keep its output here')).toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Recent commands' }), { button: 0, ctrlKey: false });
    const menu = await screen.findByRole('menu', { name: 'Recent commands' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'npm test' }));
    expect(screen.getByLabelText('Command')).toHaveValue('npm test');
    await waitFor(() => expect(screen.getByLabelText('Command')).toHaveFocus());
    expect(_api.terminal.write).not.toHaveBeenCalled();
  });

  it('records Ran only when the write was accepted, and says so when it was not', async () => {
    render(<RunPanel />);
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm run dev' } });
    _api.terminal.write.mockRejectedValueOnce(new Error('pane gone'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    expect(screen.queryByText('Ran')).toBeNull();
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'error', message: 'Could not send to the run terminal' });
    useToastStore.setState({ toasts: [] });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    expect(screen.getByText('Ran')).toBeInTheDocument();
  });

  it('returns focus to the command field after Clear recent commands', async () => {
    localStorage.setItem(recentStorageKey(ACTIVE), JSON.stringify(['npm test']));
    render(<RunPanel />);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Recent commands' }), { button: 0, ctrlKey: false });
    const menu = await screen.findByRole('menu', { name: 'Recent commands' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Clear recent commands' }));
    await waitFor(() => expect(screen.getByLabelText('Command')).toHaveFocus());
  });

  it('has no recent-commands button before anything was run', () => {
    render(<RunPanel />);
    expect(screen.queryByRole('button', { name: 'Recent commands' })).toBeNull();
  });
});

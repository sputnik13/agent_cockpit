// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const _api = vi.hoisted(() => {
  const tmuxControl = {
    open: vi.fn().mockResolvedValue('agent-cockpit-test'),
    close: vi.fn().mockResolvedValue(undefined),
    command: vi.fn().mockResolvedValue({ num: 1, error: false, lines: [] }),
    input: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn().mockResolvedValue(undefined),
    capturePane: vi.fn().mockResolvedValue([]),
  };
  const events = { onTmux: vi.fn(() => () => {}) };
  const fake = { tmuxControl, events };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.matchMedia ??= (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  });
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import { RunPanel } from './RunPanel';
import { useTmuxStore, emptyView, type WindowState } from '../tmux/tmuxStore';
import { resetControlSession } from '../tmux/controlSession';
import * as paneRegistry from '../tmux/controlPaneRegistry';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { recentStorageKey, useRunHistoryStore } from './runHistoryStore';

const ACTIVE = 'proj-run';
const leaf = (paneId: string): WindowState['layout'] => ({ type: 'leaf', paneId, w: 80, h: 24, x: 0, y: 0 });

/** Replace the active project's view slice (the panel renders the active slice). */
function setActiveSlice(partial: Partial<ReturnType<typeof emptyView>>): void {
  useTmuxStore.setState((st) => ({
    activeProjectId: ACTIVE,
    byProject: { ...st.byProject, [ACTIVE]: { ...emptyView(), isOpen: true, ...partial } },
  }));
}

beforeEach(() => {
  resetControlSession();
  useTmuxStore.getState().reset();
  useTmuxStore.getState().setActiveProject(ACTIVE);
  useProjectsStore.setState({ activeId: ACTIVE });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'control-mode' } }));
});
afterEach(() => {
  cleanup();
  paneRegistry.disposeAll();
  paneRegistry.stopReaper();
});

describe('RunPanel control-mode binding', () => {
  it('binds the run pane when a window literally named run-1 has a layout', async () => {
    const { container } = render(<RunPanel />);
    act(() => {
      setActiveSlice({
        windowOrder: ['@1'],
        windows: { '@1': { windowId: '@1', name: 'run-1', layout: leaf('%7') } },
        panes: { '%7': { paneId: '%7', windowId: '@1' } },
      });
    });
    // Bound to the run-1 survivor's pane → the pane host (xterm) is mounted,
    // not the "Starting the run window…" placeholder.
    expect(screen.queryByText('Starting the run window…')).not.toBeInTheDocument();
    expect(container.querySelector('.ac-term')).not.toBeNull();
  });

  it('does NOT bind to a survivor named run-2 (reconcile must rename it to run-1)', () => {
    render(<RunPanel />);
    act(() => {
      setActiveSlice({
        windowOrder: ['@1'],
        // A run survivor that was NOT renamed to run-1 leaves Run dead.
        windows: { '@1': { windowId: '@1', name: 'run-2', layout: leaf('%7') } },
        panes: { '%7': { paneId: '%7', windowId: '@1' } },
      });
    });
    expect(screen.getByText('Starting the run window…')).toBeInTheDocument();
  });

  it('shows why the run window could not start, with Retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    _api.tmuxControl.open.mockRejectedValueOnce(new Error('tmux is not available'));
    render(<RunPanel />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The run window could not start');
    expect(alert).toHaveTextContent('tmux is not available');
    expect(screen.getByRole('button', { name: 'Show in Logs' })).toBeInTheDocument();
    _api.tmuxControl.open.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(_api.tmuxControl.open).toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows reconnecting, not the failure, when the open fails while main reattaches a dropped link', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useSessionStore.getState().setStatus(ACTIVE, { state: 'reconnecting', since: new Date().toISOString() });
    try {
      _api.tmuxControl.open.mockRejectedValueOnce(new Error('tmux control channel closed'));
      render(<RunPanel />);
      expect(await screen.findByText('Reconnecting to the run window…')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    } finally {
      useSessionStore.getState().setStatus(ACTIVE, { state: 'connected', since: new Date().toISOString() });
    }
  });
});

describe('RunPanel command field, recent commands and state line', () => {
  const setRunCommand = vi.fn().mockResolvedValue(undefined);
  /** A bound run-1 pane, so Run and Stop reach tmux. */
  function bindRunPane(): void {
    act(() => {
      setActiveSlice({
        windowOrder: ['@1'],
        windows: { '@1': { windowId: '@1', name: 'run-1', layout: leaf('%7') } },
        panes: { '%7': { paneId: '%7', windowId: '@1' } },
      });
    });
  }
  beforeEach(() => {
    // This setup has no usable localStorage, so install a Map-backed fake (as workspaceTabsStore.test.ts does).
    const store = new Map<string, string>();
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    } as unknown as Storage;
    useRunHistoryStore.setState({ recent: {}, activity: {} });
    useProjectsStore.setState({ setRunCommand } as never);
    _api.tmuxControl.input.mockClear();
  });

  it('labels the command field and says what the panel is for until something is run', async () => {
    render(<RunPanel />);
    bindRunPane();
    const field = screen.getByLabelText('Command');
    expect(field).toHaveAttribute('placeholder', 'e.g. npm run dev');
    expect(screen.getByText('Run a command and keep its output here')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'npm test' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    expect(_api.tmuxControl.input).toHaveBeenCalled();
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
    bindRunPane();
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm run dev' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    });
    expect(screen.getByText(/Stop \(Ctrl-C\) sent at/)).toBeInTheDocument();
  });

  it('offers recent commands; choosing one fills the field without running it', async () => {
    localStorage.setItem(recentStorageKey(ACTIVE), JSON.stringify(['npm run build', 'npm test']));
    render(<RunPanel />);
    bindRunPane();
    expect(screen.queryByText('Run a command and keep its output here')).toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Recent commands' }), { button: 0, ctrlKey: false });
    const menu = await screen.findByRole('menu', { name: 'Recent commands' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'npm test' }));
    expect(screen.getByLabelText('Command')).toHaveValue('npm test');
    await waitFor(() => expect(screen.getByLabelText('Command')).toHaveFocus());
    expect(_api.tmuxControl.input).not.toHaveBeenCalled();
  });

  it('has no recent-commands button before anything was run', () => {
    render(<RunPanel />);
    expect(screen.queryByRole('button', { name: 'Recent commands' })).toBeNull();
  });

  it('records nothing when there is no run window to type into yet', async () => {
    render(<RunPanel />);
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm test' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    expect(_api.tmuxControl.input).not.toHaveBeenCalled();
    expect(screen.queryByText(/^Ran$/)).toBeNull();
    expect(useRunHistoryStore.getState().activity[ACTIVE]).toBeUndefined();
  });
});

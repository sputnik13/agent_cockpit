// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { LogEntry, LogsFilter } from '@shared/logs';
import { useLogsStore } from '../providerClient/logsStore';
import { useHostsStore } from '../hosts/hostsStore';
import type { HostInfo } from '@shared/hosts';
import { Toaster, useToastStore } from '../ui/Toast';
import { LogViewerBody } from './LogViewerBody';

/**
 * The Logs view (docs/design/ui-ux-revamp.md, "Logs redesign"): columns,
 * collapse, level chips, search, filters, states, follow, details, keys, copy.
 */

beforeAll(() => {
  // Radix menus capture the pointer and scroll items into view; jsdom has neither.
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
});

const HOME = '/Users/ana';
let clock = Date.parse('2026-12-19T10:00:00.000Z');
function entry(over: Partial<LogEntry> = {}): LogEntry {
  clock += 1000;
  return { ts: new Date(clock).toISOString(), level: 'info', source: 'app', message: 'hello', ...over };
}

type Mock = ReturnType<typeof vi.fn>;
let api: { logs: Record<string, Mock>; events: Record<string, Mock>; homeDir: Mock; projects: Record<string, Mock> };
let clipboard: Mock;

function installApi(opts: { takeFilter?: LogsFilter | null } = {}) {
  api = {
    logs: {
      get: vi.fn().mockResolvedValue([]),
      append: vi.fn().mockResolvedValue(undefined),
      readEarlier: vi.fn().mockResolvedValue({ entries: [], reachedStart: true }),
      reveal: vi.fn().mockResolvedValue(undefined),
      export: vi.fn().mockResolvedValue('/Users/ana/Desktop/x.log'),
      takeFilter: vi.fn().mockResolvedValue(opts.takeFilter ?? null),
    },
    events: { onLog: vi.fn().mockReturnValue(() => {}), onLogsFilter: vi.fn().mockReturnValue(() => {}) },
    homeDir: vi.fn().mockResolvedValue(HOME),
    projects: { list: vi.fn().mockResolvedValue([{ id: 'p9', label: 'named-later' }]) },
  };
  (window as unknown as { api: unknown }).api = api;
  clipboard = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboard }, configurable: true });
}

async function renderView(): Promise<void> {
  render(
    <>
      <LogViewerBody />
      <Toaster />
    </>,
  );
  // The filter and home directory arrive asynchronously.
  await act(async () => {
    await Promise.resolve();
  });
}

const add = (...es: LogEntry[]): void => act(() => useLogsStore.getState().addEntries(es));
const openMenu = (name: string | RegExp): void => {
  fireEvent.pointerDown(screen.getByRole('button', { name }), { button: 0, ctrlKey: false });
};
const rows = (): HTMLElement[] => screen.queryAllByRole('option');

beforeEach(() => {
  installApi();
  useLogsStore.getState().clearEntries();
  useToastStore.setState({ toasts: [] });
  useHostsStore.setState({ hosts: [], load: 'idle', error: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('LogViewerBody columns and rows', () => {
  it('shows time, level as word and icon, source, message and project tag; no Host column without hosts', async () => {
    add(entry({ level: 'error', source: 'terminal', message: 'cannot open', scope: { project: 'p1', projectName: 'cockpit' } }));
    await renderView();
    const [row] = rows();
    expect(row).toHaveTextContent('ERROR');
    expect(row!.querySelector('svg')).not.toBeNull();
    expect(row).toHaveTextContent('terminal');
    expect(row).toHaveTextContent('cannot open');
    expect(row).toHaveTextContent('cockpit');
    expect(row).toHaveTextContent(/\d\d:\d\d:\d\d\.\d{3}/);
    expect(screen.queryByText('Host')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Host' })).toBeNull();
  });

  it('names a project an entry carries only by id from the project list', async () => {
    add(entry({ message: 'connected', source: 'connection', scope: { project: 'p9' } }));
    await renderView();
    expect(within(rows()[0]!).getByText('named-later')).toBeInTheDocument();
  });

  it('adds the Host column and filter only when an entry names a host', async () => {
    add(entry({ message: 'local' }), entry({ message: 'remote', scope: { host: 'devbox' } }));
    await renderView();
    // The column header and the filter chip.
    expect(screen.getAllByText('Host')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Host' })).toBeInTheDocument();
    expect(within(rows()[1]!).getByText('devbox')).toBeInTheDocument();
  });

  it('collapses identical consecutive entries into one row with a count', async () => {
    add(entry({ message: 'retrying' }), entry({ message: 'retrying' }), entry({ message: 'retrying' }), entry({ message: 'done' }));
    await renderView();
    expect(rows()).toHaveLength(2);
    expect(within(rows()[0]!).getByText('×3')).toBeInTheDocument();
    expect(screen.getByText('4 of 4 shown')).toBeInTheDocument();
  });
});

describe('LogViewerBody filters', () => {
  it('counts each level on its chip, hides Debug by default and shows it when turned on', async () => {
    add(entry({ level: 'error' }), entry({ level: 'debug', message: 'dbg' }), entry({ level: 'info', message: 'inf' }));
    await renderView();
    const debug = screen.getByRole('button', { name: /Debug/ });
    expect(debug).toHaveAttribute('aria-pressed', 'false');
    expect(debug).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: /Error/ })).toHaveTextContent('1');
    expect(screen.queryByText('dbg')).toBeNull();
    fireEvent.click(debug);
    expect(screen.getByText('dbg')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Info/ }));
    expect(screen.queryByText('inf')).toBeNull();
  });

  it('searches messages and fields, and `/` focuses the search', async () => {
    add(entry({ message: 'ssh timeout' }), entry({ message: 'ok', fields: { phase: 'handshake' } }), entry({ message: 'other' }));
    await renderView();
    const search = screen.getByRole('searchbox', { name: 'Search logs' });
    fireEvent.keyDown(screen.getByRole('listbox'), { key: '/' });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: 'handshake' } });
    expect(rows()).toHaveLength(1);
    expect(screen.getByText('ok')).toBeInTheDocument();
    // Escape in the search clears it.
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(rows()).toHaveLength(3);
  });

  it('filters to one source from the Source chip', async () => {
    add(entry({ source: 'connection', message: 'conn' }), entry({ source: 'terminal', message: 'term' }));
    await renderView();
    openMenu('Source');
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'connection' }));
    // The Source menu stays open for more choices.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.getByText('conn')).toBeInTheDocument();
    expect(screen.queryByText('term')).toBeNull();
    expect(screen.getByRole('button', { name: 'Source: connection' })).toBeInTheDocument();
  });

  it('filters by time from the Time chip', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-19T12:00:00.000Z'));
    add(entry({ ts: '2026-12-19T11:59:00.000Z', message: 'recent' }), entry({ ts: '2026-12-19T09:00:00.000Z', message: 'old' }));
    await renderView();
    openMenu('Time');
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Last 15 minutes' }));
    expect(screen.getByText('recent')).toBeInTheDocument();
    expect(screen.queryByText('old')).toBeNull();
  });

  it('offers a Project filter only when entries name a project', async () => {
    add(entry({ message: 'a' }));
    await renderView();
    expect(screen.queryByRole('button', { name: 'Project' })).toBeNull();
    add(entry({ message: 'b', scope: { project: 'p1', projectName: 'cockpit' } }));
    openMenu('Project');
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'cockpit' }));
    expect(screen.queryByText('a')).toBeNull();
    expect(screen.getByText('b')).toBeInTheDocument();
  });
});

describe('LogViewerBody states', () => {
  it('says there are no entries yet, offering to load earlier ones', async () => {
    useLogsStore.setState({ earlier: { loading: false, error: null, reachedStart: false } });
    await renderView();
    expect(screen.getByText('No entries yet')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Load earlier entries from the log file' })[0]!);
    expect(api.logs.readEarlier).toHaveBeenCalled();
  });

  it('says when the log file cannot be read, with Retry', async () => {
    api.logs.readEarlier!.mockRejectedValueOnce(new Error('EACCES: permission denied'));
    await renderView();
    await act(async () => {
      await useLogsStore.getState().loadEarlier();
    });
    expect(screen.getByText('The log file could not be read')).toBeInTheDocument();
    expect(screen.getByText('EACCES: permission denied')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('The log file could not be read')).toBeNull());
  });

  it('shows a no-match state with Clear search and Search the whole log file', async () => {
    add(entry({ message: 'alpha' }));
    await renderView();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search logs' }), { target: { value: 'zzz' } });
    expect(screen.getByText('No entries match')).toBeInTheDocument();
    expect(screen.getByText(/Search "zzz"/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Search the whole log file' }));
    await waitFor(() => expect(api.logs.readEarlier).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Searched the whole log file\./)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByText('alpha')).toBeInTheDocument();
  });

  it('clears the view without deleting, and Undo brings the entries back', async () => {
    add(entry({ message: 'kept' }));
    await renderView();
    openMenu('More');
    fireEvent.click(await screen.findByRole('menuitem', { name: /Clear view/ }));
    expect(screen.getByText('The view is cleared')).toBeInTheDocument();
    expect(screen.queryByText('kept')).toBeNull();
    // New entries still appear.
    add(entry({ message: 'new one' }));
    expect(screen.getByText('new one')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByText('kept')).toBeInTheDocument();
  });
});

describe('LogViewerBody follow, details and keys', () => {
  it('pauses following and offers a pill for new entries that resumes it', async () => {
    add(entry({ message: 'first' }));
    await renderView();
    const follow = screen.getByRole('switch', { name: 'Follow' });
    expect(follow).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(follow);
    expect(follow).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Following is paused.')).toBeInTheDocument();
    add(entry({ message: 'second' }), entry({ message: 'third' }));
    const pill = screen.getByRole('button', { name: /2 new entries · Follow/ });
    fireEvent.click(pill);
    expect(follow).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('button', { name: /new entries · Follow/ })).toBeNull();
  });

  it('leaves Escape with Ctrl, Cmd or Alt held to its own meaning', async () => {
    add(entry({ source: 'connection', message: 'one', event: 'connection.state' }));
    await renderView();
    const list = screen.getByRole('listbox');
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'Enter' });
    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      fireEvent.keyDown(list, { key: 'Escape', ...mod });
      expect(screen.getByRole('region', { name: 'Entry details' })).toBeInTheDocument();
    }
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Entry details' })).toBeNull();
  });

  it('selects with arrows, opens details with Enter, closes with Escape, and filters to the source', async () => {
    add(entry({ source: 'connection', message: 'one', event: 'connection.state' }), entry({ source: 'terminal', message: 'two' }));
    await renderView();
    const list = screen.getByRole('listbox');
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(list, { key: 'ArrowUp' });
    expect(rows()[0]).toHaveAttribute('aria-selected', 'true');
    // Selecting pauses following.
    expect(screen.getByRole('switch', { name: 'Follow' })).toHaveAttribute('aria-checked', 'false');
    fireEvent.keyDown(list, { key: 'Enter' });
    const details = screen.getByRole('region', { name: 'Entry details' });
    expect(within(details).getByText('connection.state')).toBeInTheDocument();
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Entry details' })).toBeNull();
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(rows()[0]).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(list, { key: 'Escape' });
    expect(screen.getByRole('switch', { name: 'Follow' })).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(rows()[0]!);
    fireEvent.click(within(screen.getByRole('region', { name: 'Entry details' })).getByRole('button', { name: 'Filter to this source' }));
    expect(screen.queryByText('two')).toBeNull();
    expect(screen.getByRole('button', { name: 'Source: connection' })).toBeInTheDocument();
  });

  it('a key combination is neither taken nor prevented; only a plain key or exact Cmd/Ctrl+C is', async () => {
    add(entry({ message: 'one' }), entry({ message: 'two' }));
    await renderView();
    const list = screen.getByRole('listbox');
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
    // fireEvent.keyDown returns false when the handler prevented the default.
    for (const init of [{ shiftKey: true }, { altKey: true }, { metaKey: true }, { ctrlKey: true }]) {
      expect(fireEvent.keyDown(list, { key: 'ArrowUp', ...init })).toBe(true);
      expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
      expect(fireEvent.keyDown(list, { key: 'Enter', ...init })).toBe(true);
      expect(screen.queryByRole('region', { name: 'Entry details' })).toBeNull();
    }
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
      expect(fireEvent.keyDown(list, { key: '/', ...init })).toBe(true);
      expect(screen.getByRole('searchbox')).not.toHaveFocus();
    }
    for (const init of [
      { metaKey: true, shiftKey: true },
      { ctrlKey: true, altKey: true },
      { metaKey: true, ctrlKey: true },
      { key: 'c' },
    ]) {
      expect(fireEvent.keyDown(list, { key: 'c', ...init })).toBe(true);
    }
    expect(clipboard).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(list, { key: 'c', ctrlKey: true })).toBe(false);
    await waitFor(() => expect(clipboard).toHaveBeenCalledTimes(1));
    expect(fireEvent.keyDown(list, { key: 'ArrowUp' })).toBe(false);
    expect(rows()[0]).toHaveAttribute('aria-selected', 'true');
  });
});

describe('LogViewerBody copy and export', () => {
  it('copies with the home directory as ~ until that is turned off', async () => {
    add(entry({ level: 'error', message: `cannot open ${HOME}/dev/x` }));
    await renderView();
    fireEvent.click(rows()[0]!);
    fireEvent.click(within(screen.getByRole('region', { name: 'Entry details' })).getByRole('button', { name: 'Copy entry' }));
    await waitFor(() => expect(clipboard).toHaveBeenCalledTimes(1));
    expect(clipboard.mock.calls[0]![0]).toContain('cannot open ~/dev/x');

    openMenu(/^Copy$/);
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /Hide my home directory in copies/ }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'c', metaKey: true });
    await waitFor(() => expect(clipboard).toHaveBeenCalledTimes(2));
    expect(clipboard.mock.calls[1]![0]).toContain(`cannot open ${HOME}/dev/x`);
  });

  it('exports the shown entries with the home directory as ~', async () => {
    add(entry({ message: `wrote ${HOME}/a` }), entry({ level: 'debug', message: 'hidden' }));
    await renderView();
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    await waitFor(() => expect(api.logs.export).toHaveBeenCalled());
    const [text, name] = api.logs.export!.mock.calls[0]! as [string, string];
    expect(text).toContain('wrote ~/a');
    expect(text).not.toContain('hidden');
    expect(name).toMatch(/^agent-cockpit-logs-\d{8}-\d{4}\.log$/);
  });
});

describe('LogViewerBody Show in Logs', () => {
  it('opens filtered, says what is shown, and Show everything resets it', async () => {
    installApi({ takeFilter: { levels: ['error', 'warn'], project: { id: 'p1', name: 'cockpit' } } });
    add(
      entry({ level: 'error', message: 'bad', scope: { project: 'p1' } }),
      entry({ level: 'info', message: 'fine', scope: { project: 'p1' } }),
      entry({ level: 'error', message: 'elsewhere', scope: { project: 'p2' } }),
    );
    await renderView();
    expect(screen.getByText('Showing errors and warnings about cockpit')).toBeInTheDocument();
    expect(screen.getByText('bad')).toBeInTheDocument();
    expect(screen.queryByText('fine')).toBeNull();
    expect(screen.queryByText('elsewhere')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show everything' }));
    expect(screen.queryByText('Showing errors and warnings about cockpit')).toBeNull();
    expect(screen.getByText('fine')).toBeInTheDocument();
    expect(screen.getByText('elsewhere')).toBeInTheDocument();
  });

  it('applies a filter pushed while the window is open', async () => {
    let push: ((f: LogsFilter) => void) | null = null;
    api.events.onLogsFilter!.mockImplementation((h: (f: LogsFilter) => void) => {
      push = h;
      return () => {};
    });
    add(entry({ level: 'info', source: 'renderer', message: 'r' }), entry({ level: 'info', source: 'app', message: 'a' }));
    await renderView();
    act(() => push!({ sources: ['renderer'] }));
    expect(screen.getByText('Showing entries from renderer')).toBeInTheDocument();
    expect(screen.queryByText('a')).toBeNull();
  });
});

describe('LogViewerBody keys from wherever focus is', () => {
  const active = (): Element => document.activeElement ?? document.body;
  const press = (key: string, init: Record<string, unknown> = {}): void => {
    fireEvent.keyDown(active(), { key, ...init });
  };

  it('takes focus when it opens, so arrows, Enter and Escape work at once', async () => {
    add(entry({ message: 'one' }), entry({ message: 'two', event: 'x.y' }));
    await renderView();
    expect(active()).toBe(screen.getByRole('listbox'));
    press('ArrowDown');
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
    press('Enter');
    expect(screen.getByRole('region', { name: 'Entry details' })).toBeInTheDocument();
    press('Escape');
    expect(screen.queryByRole('region', { name: 'Entry details' })).toBeNull();
  });

  it('takes focus when it opens empty, so `/` reaches the search', async () => {
    await renderView();
    expect(active()).not.toBe(document.body);
    press('/');
    expect(screen.getByRole('searchbox', { name: 'Search logs' })).toHaveFocus();
  });

  it('gets focus back from the Copy menu, and keys still work there', async () => {
    add(entry({ message: 'one' }), entry({ message: 'two' }));
    await renderView();
    openMenu(/^Copy$/);
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /Hide my home directory in copies/ }));
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(active()).not.toBe(document.body);
    press('ArrowUp');
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
    expect(active()).toBe(screen.getByRole('listbox'));
  });

  it('keeps focus in the view after Clear view from the More menu', async () => {
    add(entry({ message: 'one' }));
    await renderView();
    openMenu('More');
    fireEvent.click(await screen.findByRole('menuitem', { name: /Clear view/ }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(screen.getByText('The view is cleared')).toBeInTheDocument();
    expect(active()).not.toBe(document.body);
    press('/');
    expect(screen.getByRole('searchbox', { name: 'Search logs' })).toHaveFocus();
  });

  it('puts focus on the list after Clear search from the no-match state', async () => {
    add(entry({ message: 'one' }), entry({ message: 'two' }));
    await renderView();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search logs' }), { target: { value: 'zzz' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(active()).toBe(screen.getByRole('listbox'));
    press('ArrowDown');
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
  });

  it("keys inside an open menu are the menu's: copy does not fire, Escape keeps the selection", async () => {
    add(entry({ message: 'one' }), entry({ message: 'two' }));
    await renderView();
    fireEvent.click(rows()[0]!);
    press('Escape'); // closes the details; the row stays selected
    expect(rows()[0]).toHaveAttribute('aria-selected', 'true');
    openMenu('Source');
    const item = await screen.findByRole('menuitemcheckbox', { name: 'connection' });
    // The view's own keys do not act from inside the menu (its content is portalled out of the view).
    fireEvent.keyDown(item, { key: 'c', metaKey: true });
    fireEvent.keyDown(item, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(rows()[0]).toHaveAttribute('aria-selected', 'true');
    await act(async () => {
      await Promise.resolve();
    });
    expect(clipboard).not.toHaveBeenCalled();
  });

  it('Escape in an empty search returns to the view even when no list is shown', async () => {
    await renderView();
    const search = screen.getByRole('searchbox', { name: 'Search logs' });
    search.focus();
    press('Escape');
    expect(active()).not.toBe(search);
    expect(active()).not.toBe(document.body);
  });
});

describe('LogViewerBody keys after a control that removes itself', () => {
  const active = (): Element => document.activeElement ?? document.body;
  const press = (key: string): void => {
    fireEvent.keyDown(active(), { key });
  };
  /** Focus a control the way a user does, then use it. */
  const use = (el: HTMLElement): void => {
    el.focus();
    expect(el).toHaveFocus();
    fireEvent.click(el);
  };
  const search = (): HTMLElement => screen.getByRole('searchbox', { name: 'Search logs' });

  it('after Show cleared entries', async () => {
    add(entry({ message: 'one' }), entry({ message: 'two' }));
    await renderView();
    act(() => {
      useLogsStore.getState().clearView();
    });
    use(screen.getAllByRole('button', { name: 'Show cleared entries' })[0]!);
    expect(rows()).toHaveLength(2);
    press('ArrowDown');
    expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
  });

  it("after a toast's Undo", async () => {
    add(entry({ message: 'kept' }));
    await renderView();
    openMenu('More');
    fireEvent.click(await screen.findByRole('menuitem', { name: /Clear view/ }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    use(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByText('kept')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull());
    press('/');
    expect(search()).toHaveFocus();
  });

  it('after the new-entries pill', async () => {
    add(entry({ message: 'first' }));
    await renderView();
    fireEvent.click(screen.getByRole('switch', { name: 'Follow' }));
    add(entry({ message: 'second' }), entry({ message: 'third' }));
    use(screen.getByRole('button', { name: /2 new entries · Follow/ }));
    expect(screen.queryByRole('button', { name: /new entries · Follow/ })).toBeNull();
    press('ArrowUp');
    expect(rows()[2]).toHaveAttribute('aria-selected', 'true');
  });

  it('after Load earlier entries', async () => {
    api.logs.readEarlier!.mockResolvedValueOnce({ entries: [entry({ message: 'from the file' })], reachedStart: true });
    useLogsStore.setState({ earlier: { loading: false, error: null, reachedStart: false } });
    await renderView();
    await act(async () => {
      use(screen.getAllByRole('button', { name: 'Load earlier entries from the log file' })[0]!);
    });
    expect(await screen.findByText('from the file')).toBeInTheDocument();
    press('/');
    expect(search()).toHaveFocus();
  });

  it('after Search the whole log file', async () => {
    add(entry({ message: 'alpha' }));
    useLogsStore.setState({ earlier: { loading: false, error: null, reachedStart: false } });
    await renderView();
    fireEvent.change(search(), { target: { value: 'zzz' } });
    await act(async () => {
      use(screen.getByRole('button', { name: 'Search the whole log file' }));
    });
    await waitFor(() => expect(screen.getByText(/Searched the whole log file\./)).toBeInTheDocument());
    press('Escape');
    press('/');
    expect(search()).toHaveFocus();
  });

  it('typing in the search is never taken', async () => {
    add(entry({ message: 'one' }));
    await renderView();
    search().focus();
    fireEvent.keyDown(search(), { key: 'ArrowDown' });
    expect(rows()[0]).toHaveAttribute('aria-selected', 'false');
    fireEvent.keyDown(search(), { key: '/' });
    expect(search()).toHaveFocus();
  });
});

describe('LogViewerBody keys from the page body', () => {
  it('Enter opens the selected entry and Escape closes it when focus is on the body', async () => {
    add(entry({ message: 'one', event: 'x.y' }), entry({ message: 'two' }));
    await renderView();
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowUp' });
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(screen.getByRole('region', { name: 'Entry details' })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Entry details' })).toBeNull();
  });
});

describe('LogViewerBody hosts and windows (package 15)', () => {
  const host = (over: Partial<HostInfo>): HostInfo => ({
    hostId: 'h1',
    kind: 'remote',
    name: 'devbox',
    named: false,
    shortCode: 'dev',
    hue: 2,
    address: 'ana@devbox:22',
    addressFields: { user: 'ana', host: 'devbox', port: 22 },
    target: null,
    identityFile: null,
    state: 'disconnected',
    detail: null,
    since: null,
    projectIds: ['p1'],
    ...over,
  });
  const hosts = (): void =>
    useHostsStore.setState({
      hosts: [
        host({ hostId: 'local', kind: 'local', name: 'This computer', shortCode: 'loc', hue: null, address: null, state: 'connected', projectIds: ['p2'] }),
        host({}),
      ],
      load: 'ready',
    });

  it('shows each host with its state and problem count, and a press filters to it (again: every host)', async () => {
    hosts();
    add(
      entry({ level: 'error', message: 'reattach failed', scope: { project: 'p1' } }),
      entry({ level: 'warn', message: 'keepalive missed', scope: { hostId: 'h1' } }),
      entry({ level: 'info', message: 'changes refreshed', scope: { project: 'p2' } }),
    );
    await renderView();
    const strip = screen.getByRole('group', { name: 'Hosts' });
    const devbox = within(strip).getByRole('button', { name: /devbox/ });
    expect(devbox).toHaveTextContent('offline · 1 error, 1 warning');
    expect(within(strip).getByRole('button', { name: /This computer/ })).toHaveTextContent('connected');
    // Rows show the host's chip, the state in its name, never by hue alone.
    expect(within(rows()[0]!).getByRole('img', { name: 'host devbox, offline' })).toBeInTheDocument();
    expect(within(rows()[2]!).getByRole('img', { name: 'host This computer, connected' })).toBeInTheDocument();
    fireEvent.click(devbox);
    expect(devbox).toHaveAttribute('aria-pressed', 'true');
    expect(rows()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Host: devbox' })).toBeInTheDocument();
    fireEvent.click(devbox);
    expect(rows()).toHaveLength(3);
  });

  it('has no host strip while the host list is unknown (an older main process)', async () => {
    add(entry({ scope: { project: 'p1' } }));
    await renderView();
    expect(screen.queryByRole('group', { name: 'Hosts' })).toBeNull();
  });

  it('opens filtered to a host from the offline card or Hosts, saying so', async () => {
    hosts();
    installApi({ takeFilter: { levels: ['error', 'warn'], host: { id: 'h1', name: 'devbox' } } });
    add(entry({ level: 'error', message: 'on devbox', scope: { project: 'p1' } }), entry({ level: 'error', message: 'local', scope: { project: 'p2' } }));
    await renderView();
    expect(screen.getByText('Showing errors and warnings on devbox')).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent('on devbox');
  });

  it('Go to window names the project and the window; Open Hosts asks for the Hosts dialog', async () => {
    hosts();
    const goTo = vi.fn().mockResolvedValue(true);
    api.logs['goTo'] = goTo;
    add(entry({ level: 'error', message: 'terminal failed', scope: { project: 'p1', window: '@3', windowKind: 'terminal', windowName: 'server' } }));
    await renderView();
    fireEvent.click(rows()[0]!);
    const details = screen.getByRole('region', { name: 'Entry details' });
    expect(details).toHaveTextContent('server');
    fireEvent.click(within(details).getByRole('button', { name: 'Go to window' }));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith({ target: 'window', projectId: 'p1', window: '@3', windowKind: 'terminal' }));
    fireEvent.click(within(details).getByRole('button', { name: 'Open Hosts' }));
    await waitFor(() => expect(goTo).toHaveBeenCalledWith({ target: 'hosts' }));
  });

  it('offers Go to project for an entry about a project but no window, and neither for one about nothing', async () => {
    api.logs['goTo'] = vi.fn().mockResolvedValue(false);
    add(entry({ message: 'about p1', scope: { project: 'p1' } }), entry({ message: 'about nothing' }));
    await renderView();
    fireEvent.click(rows()[0]!);
    let details = screen.getByRole('region', { name: 'Entry details' });
    fireEvent.click(within(details).getByRole('button', { name: 'Go to project' }));
    // No main window to take it: said, not silent.
    await waitFor(() => expect(screen.getByText('The main window is not open')).toBeInTheDocument());
    fireEvent.click(rows()[1]!);
    details = screen.getByRole('region', { name: 'Entry details' });
    expect(within(details).queryByRole('button', { name: /Go to/ })).toBeNull();
    expect(within(details).queryByRole('button', { name: 'Open Hosts' })).toBeNull();
  });

  it('docked, it takes no Show in Logs filter and its keys stay inside the panel', async () => {
    installApi({ takeFilter: { levels: ['error'] } });
    add(entry({ message: 'one' }), entry({ message: 'two' }));
    render(
      <>
        <LogViewerBody home="panel" />
        <button type="button">elsewhere</button>
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.logs['takeFilter']).not.toHaveBeenCalled();
    // A key on the page body (another panel had focus and lost it) is not the view's.
    fireEvent.keyDown(document.body, { key: 'ArrowUp' });
    expect(rows().some((r) => r.getAttribute('aria-selected') === 'true')).toBe(false);
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'ArrowUp' });
    expect(rows().some((r) => r.getAttribute('aria-selected') === 'true')).toBe(true);
  });
});

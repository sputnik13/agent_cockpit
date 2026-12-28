// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { Changeset, FileChange, WorktreeRecord } from '@shared/ipc/channels';
import { locationKey } from '@shared/hostProject/keys';
import {
  COPY_ABSOLUTE_LABEL,
  COPY_RELATIVE_LABEL,
  DOWNLOAD_LABEL,
  DOWNLOAD_UNAVAILABLE_TITLE,
} from '@renderer/files/rowMenu';

// `cockpit` resolves `window.api` at module-import time, so the bridge mock must
// be installed before the panel/store modules are dynamically imported.

const PROJECT = 'test-project';
/** The project's home location key: the panel stores are keyed by it. */
const K = locationKey('local', '/repo/main');

function makeWorktree(over: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    path: '/repo/main',
    branch: 'main',
    head: 'abc123',
    locked: false,
    prunable: false,
    detached: false,
    ...over,
  };
}

function makeFile(over: Partial<FileChange> & Pick<FileChange, 'status' | 'newPath'>): FileChange {
  return {
    oldPath: null,
    isBinary: false,
    isGenerated: false,
    sizeBytes: null,
    staged: false,
    ...over,
  };
}

function makeChangeset(files: FileChange[]): Changeset {
  return {
    worktree: '/repo/main',
    baseline: 'HEAD',
    baselineKind: 'HEAD',
    files,
    generatedAt: '2026-05-24T00:00:00.000Z',
  };
}

function makeLargeChangeset(count: number): Changeset {
  return makeChangeset(
    Array.from({ length: count }, (_, index) =>
      makeFile({
        status: 'modified',
        newPath: `src/${index.toString().padStart(5, '0')}.ts`,
      }),
    ),
  );
}

function installApi(overrides: {
  listWorktrees?: ReturnType<typeof vi.fn>;
  getChangeset?: ReturnType<typeof vi.fn>;
  onWatch?: ReturnType<typeof vi.fn>;
  saveAs?: ReturnType<typeof vi.fn>;
} = {}) {
  const api = {
    provider: {
      listWorktrees:
        overrides.listWorktrees ?? vi.fn().mockResolvedValue([makeWorktree()]),
      getChangeset:
        overrides.getChangeset ??
        vi.fn().mockResolvedValue(
          makeChangeset([
            makeFile({ status: 'added', newPath: 'src/new.ts' }),
            makeFile({ status: 'modified', newPath: 'src/edit.ts', staged: true }),
            makeFile({ status: 'deleted', newPath: 'src/gone.ts' }),
            makeFile({ status: 'untracked', newPath: 'tmp/scratch.log' }),
          ]),
        ),
    },
    events: {
      onWatch: overrides.onWatch ?? vi.fn(() => () => {}),
    },
    files: {
      saveAs: overrides.saveAs ?? vi.fn().mockResolvedValue(null),
    },
    logs: { append: vi.fn().mockResolvedValue(undefined) },
    openDiagnostics: vi.fn().mockResolvedValue(undefined),
  };
  (globalThis as unknown as { window: { api: unknown } }).window.api = api;
  return api;
}

/** A row's path: the name and its directory are drawn apart, so match the path element itself. */
const atPath =
  (path: string) =>
  (_: string, el: Element | null): boolean =>
    el?.getAttribute('data-path') === path;

/** Stub `navigator.clipboard.writeText`; returns the spy. */
function installClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

/** Flush every pending microtask (the copy/download `.then()` chains) — same
 *  pattern as rowMenu.test.tsx, needed to prove a silent (non-)outcome rather
 *  than racing a `waitFor` that would pass on its first, too-early check. */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

async function loadModules() {
  vi.resetModules();
  const mod = await import('./ChangesPanel');
  const store = await import('./changesStore');
  const { Toaster } = await import('@renderer/ui');
  // The active slice is the one of the location the active project's panels show (its home here).
  const { localProject, seedProjects } = await import('@renderer/testing/locationFixtures');
  seedProjects([localProject(PROJECT, '/repo/main')], PROJECT);
  return { ...mod, ...store, Toaster };
}

/** panelDataSync drives loads from connection status; tests drive the addressed
 *  slice load directly: worktreeStore lists worktrees (single owner of the
 *  selection), then changesStore refreshes the changeset for it. */
async function loadSlice(): Promise<void> {
  const { useChangesStore } = await import('./changesStore');
  const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');
  await act(async () => {
    await useWorktreeStore.getState().loadWorktrees(K);
    await useChangesStore.getState().refresh(K);
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  // Fresh store state per test via resetModules() in loadModules().
});

describe('ChangesPanel', () => {
  it('renders one row per file with status letters', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    await screen.findByText(atPath('src/new.ts'));
    expect(screen.getByText(atPath('src/edit.ts'))).toBeInTheDocument();
    expect(screen.getByText(atPath('src/gone.ts'))).toBeInTheDocument();
    expect(screen.getByText(atPath('tmp/scratch.log'))).toBeInTheDocument();

    // Each status is a letter named by its word, never colour alone.
    expect(screen.getByLabelText('Added')).toHaveTextContent('A');
    expect(screen.getByLabelText('Modified')).toHaveTextContent('M');
    expect(screen.getByLabelText('Deleted')).toHaveTextContent('D');
    expect(screen.getByLabelText('Untracked')).toHaveTextContent('U');

    expect(screen.getByText('staged')).toBeInTheDocument();
    expect(screen.getByTestId('list-footer')).toHaveTextContent('4 files');
  });

  it('narrows the list via the text filter', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    await screen.findByText(atPath('src/new.ts'));
    fireEvent.change(screen.getByLabelText('Filter files'), { target: { value: 'edit' } });

    expect(screen.getByText(atPath('src/edit.ts'))).toBeInTheDocument();
    expect(screen.queryByText(atPath('src/new.ts'))).not.toBeInTheDocument();
    expect(screen.queryByText(atPath('tmp/scratch.log'))).not.toBeInTheDocument();
    expect(screen.getByTestId('list-footer')).toHaveTextContent('1 of 4 files');
    // Each chip counts what it would show with the text as typed.
    expect(screen.getByRole('button', { name: 'All 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Changed 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Untracked 0' })).toBeInTheDocument();
  });

  it('narrows the list via the untracked filter pill', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    await screen.findByText(atPath('src/new.ts'));
    fireEvent.click(screen.getByRole('button', { name: 'Untracked 1' }));

    expect(screen.getByText(atPath('tmp/scratch.log'))).toBeInTheDocument();
    expect(screen.queryByText(atPath('src/new.ts'))).not.toBeInTheDocument();
    expect(screen.getByTestId('list-footer')).toHaveTextContent('1 of 4 files');
  });

  it('marks a row active when selected', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    const { useChangesStore } = await import('./changesStore');
    render(<ChangesPanel />);
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.click(row);

    await waitFor(() => {
      expect(useChangesStore.getState().byLocation[K]!.selectedPath).toBe('src/new.ts');
    });
  });

  it('shows an empty state when no worktrees exist', async () => {
    installApi({ listWorktrees: vi.fn().mockResolvedValue([]) });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    expect(await screen.findByText('No worktree available')).toBeInTheDocument();
  });

  it('says a followed directory is not a git repository, and offers it in the worktree picker as the agent\'s', async () => {
    installApi({
      getChangeset: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'provider:get-changeset': Error: fatal: not a git repository (or any of the parent directories): .git")),
    });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');
    const { useChangesStore } = await import('./changesStore');
    await act(async () => {
      useWorktreeStore.getState().setWorktree(K, '/elsewhere/scratch');
      await useChangesStore.getState().refresh(K);
    });

    expect(await screen.findByText('Not a git repository')).toBeInTheDocument();
    expect(screen.getByText(/\/elsewhere\/scratch has no git repository/)).toBeInTheDocument();
    expect(screen.queryByText('No changes')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Worktree' }).textContent).toContain('scratch (agent)');
  });

  it('hides .beads rows by default and reveals them when showAllChanges is on', async () => {
    installApi({
      getChangeset: vi.fn().mockResolvedValue(
        makeChangeset([
          makeFile({ status: 'modified', newPath: 'src/edit.ts' }),
          makeFile({ status: 'modified', newPath: '.beads/issues.jsonl' }),
        ]),
      ),
    });
    const { ChangesPanel } = await loadModules();
    const { useSettingsStore } = await import('@renderer/settings/settingsStore');
    const { DEFAULT_SETTINGS } = await import('@shared/settings');
    render(<ChangesPanel />);
    await loadSlice();

    await screen.findByText(atPath('src/edit.ts'));
    expect(screen.queryByText(atPath('.beads/issues.jsonl'))).not.toBeInTheDocument();
    expect(screen.getByTestId('list-footer')).toHaveTextContent('1 file');

    await act(async () => {
      useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, showAllChanges: true } });
    });
    await screen.findByText(atPath('.beads/issues.jsonl'));
    expect(screen.getByTestId('list-footer')).toHaveTextContent('2 files');
  });

  it('virtualizes a 10,000-row list while preserving scroll, selection, and context menus', async () => {
    installApi({ getChangeset: vi.fn().mockResolvedValue(makeLargeChangeset(10_000)) });
    const { ChangesPanel, useChangesStore } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    await screen.findByText(atPath('src/00000.ts'));
    // jsdom has no layout, so ChangesPanel's documented 400 px viewport fallback
    // mounts at most 31 rows: ceil(400 / 28) visible + 8-row overscan per side.
    // The first is the "Changed" group heading, one row high like the files.
    expect(screen.getAllByTestId('change-file-row')).toHaveLength(22);
    expect(screen.getByRole('heading', { name: /Changed/ })).toHaveTextContent('Changed10,000');

    const list = screen.getByTestId('changes-virtual-list');
    expect(list).toHaveStyle({ height: `${28 * 10_001}px` });
    const scroller = list.parentElement!;
    scroller.scrollTop = 28 * 9_000;
    fireEvent.scroll(scroller);

    const laterRow = await screen.findByText(atPath('src/09000.ts'));
    expect(screen.queryByText(atPath('src/00000.ts'))).not.toBeInTheDocument();
    expect(screen.getAllByTestId('change-file-row').length).toBeLessThanOrEqual(31);

    fireEvent.click(laterRow);
    await waitFor(() => {
      expect(useChangesStore.getState().byLocation[K]!.selectedPath).toBe('src/09000.ts');
    });

    fireEvent.contextMenu(laterRow);
    expect(await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL })).toBeInTheDocument();
  });

  it('clamps virtual scrolling when a text filter or refreshed changeset shrinks the list', async () => {
    const getChangeset = vi
      .fn()
      .mockResolvedValueOnce(makeLargeChangeset(10_000))
      .mockResolvedValueOnce(makeChangeset([makeFile({ status: 'modified', newPath: 'src/after.ts' })]));
    installApi({ getChangeset });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    const list = await screen.findByTestId('changes-virtual-list');
    const scroller = list.parentElement!;
    scroller.scrollTop = 28 * 9_000;
    fireEvent.scroll(scroller);
    await screen.findByText(atPath('src/09000.ts'));

    fireEvent.change(screen.getByLabelText('Filter files'), { target: { value: '09999' } });
    expect(await screen.findByText(atPath('src/09999.ts'))).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(0);

    fireEvent.change(screen.getByLabelText('Filter files'), { target: { value: '' } });
    scroller.scrollTop = 28 * 9_000;
    fireEvent.scroll(scroller);
    await screen.findByText(atPath('src/09000.ts'));

    fireEvent.click(screen.getByRole('button', { name: 'Refresh changes' }));
    expect(await screen.findByText(atPath('src/after.ts'))).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(0);
  });
});

describe('ChangesPanel rows, groups and footer (UX revamp package 13)', () => {
  function sizedApi() {
    return installApi({
      getChangeset: vi.fn().mockResolvedValue(
        makeChangeset([
          makeFile({ status: 'modified', newPath: 'src/api/routes.ts', staged: true, linesAdded: 12, linesRemoved: 30 }),
          makeFile({ status: 'deleted', newPath: 'src/api/legacy.ts', linesAdded: 0, linesRemoved: 140 }),
          makeFile({ status: 'added', newPath: 'src/api/refund.ts', linesAdded: 58, linesRemoved: 0 }),
          makeFile({ status: 'untracked', newPath: 'notes/refund-plan.md' }),
        ]),
      ),
    });
  }

  it('labels the selects inside the control: "Worktree main" and "Compare with HEAD"', async () => {
    sizedApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    await screen.findByText(atPath('src/api/routes.ts'));
    expect(screen.getByRole('combobox', { name: 'Worktree' }).textContent).toMatch(/^Worktree.*main/);
    expect(screen.getByRole('combobox', { name: 'Compare with' }).textContent).toBe('Compare withHEAD');
  });

  it('groups the rows under Changed and Untracked headings with counts', async () => {
    sizedApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    await screen.findByText(atPath('src/api/routes.ts'));
    const list = screen.getByTestId('changes-virtual-list');
    // Headings and rows in list order: each group under its heading, in the changeset's order.
    const order = Array.from(list.children).map((el) =>
      el.getAttribute('role') === 'heading' ? `# ${el.textContent}` : el.querySelector('[data-path]')?.getAttribute('data-path'),
    );
    expect(order).toEqual([
      '# Changed3',
      'src/api/routes.ts',
      'src/api/legacy.ts',
      'src/api/refund.ts',
      '# Untracked1',
      'notes/refund-plan.md',
    ]);
    // The Untracked chip leaves one group.
    fireEvent.click(screen.getByRole('button', { name: 'Untracked 1' }));
    expect(screen.queryByRole('heading', { name: /Changed/ })).toBeNull();
    expect(screen.getByRole('heading', { name: /Untracked/ })).toBeInTheDocument();
  });

  it('draws the name brighter than its directory, and strong on the selected row', async () => {
    sizedApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    const path = await screen.findByText(atPath('src/api/routes.ts'));
    const [dir, name] = Array.from(path.children) as HTMLElement[];
    expect(dir).toHaveTextContent('src/api/');
    expect(dir!.className).toContain('text-dim');
    expect(name).toHaveTextContent('routes.ts');
    expect(name!.className).toContain('text-fg');
    expect(name!.className).not.toContain('text-dim');
    fireEvent.click(path);
    await waitFor(() => expect(name!.className).toContain('text-fg-strong'));
  });

  it('shows the size of each change, a staged tag, and the totals in the footer', async () => {
    sizedApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    const row = (p: string): HTMLElement =>
      screen.getByText(atPath(p)).closest('[data-testid="change-file-row"]') as HTMLElement;
    await screen.findByText(atPath('src/api/routes.ts'));
    expect(row('src/api/routes.ts')).toHaveTextContent('staged+12 −30');
    expect(row('src/api/refund.ts')).toHaveTextContent(/\+58$/);
    expect(row('src/api/legacy.ts')).toHaveTextContent(/−140$/);
    // An untracked file has no size.
    expect(row('notes/refund-plan.md').textContent).not.toMatch(/[+−]\d/);
    const footer = screen.getByTestId('list-footer');
    expect(footer).toHaveTextContent('4 files · +70 −170');
    expect(footer).toHaveTextContent(/updated (just now|\d+ min ago|at )/);
    // Totals follow what the list shows.
    fireEvent.change(screen.getByLabelText('Filter files'), { target: { value: 'refund' } });
    expect(footer).toHaveTextContent('2 of 4 files · +58 −0');
  });

  it('Escape in the filter field clears it', async () => {
    sizedApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    await screen.findByText(atPath('src/api/routes.ts'));
    const field = screen.getByLabelText('Filter files');
    fireEvent.change(field, { target: { value: 'refund' } });
    expect(screen.queryByText(atPath('src/api/routes.ts'))).toBeNull();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field).toHaveValue('');
    expect(screen.getByText(atPath('src/api/routes.ts'))).toBeInTheDocument();
  });
});

describe('ChangesPanel states (shared state blocks)', () => {
  it('a filter that hides every file says so and Clear filters brings them back', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    await screen.findByText(atPath('src/new.ts'));

    fireEvent.click(screen.getByRole('button', { name: /^Changed/ }));
    // The chosen status chip is marked by a check, not only by colour.
    expect(screen.getByRole('button', { name: /^Changed/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /^Changed/ }).querySelector('svg')).not.toBeNull();
    expect(screen.getByRole('button', { name: /^All/ }).querySelector('svg')).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter files' }), { target: { value: 'nothing-matches' } });

    const block = screen.getByRole('status');
    expect(block).toHaveTextContent('No file matches the filter');
    expect(block).toHaveTextContent('4 changed files are hidden by the filter.');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('textbox', { name: 'Filter files' })).toHaveValue('');
    expect(screen.getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(atPath('src/new.ts'))).toBeInTheDocument();
  });

  it('an empty change set is "No changes", not a filter miss', async () => {
    installApi({ getChangeset: vi.fn().mockResolvedValue(makeChangeset([])) });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    expect(await screen.findByText('No changes')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('a failed read is an error with its reason and Retry', async () => {
    const getChangeset = vi.fn().mockRejectedValueOnce(new Error('git exited 128')).mockResolvedValue(makeChangeset([]));
    installApi({ getChangeset });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not read changes');
    expect(alert).toHaveTextContent('git exited 128');
    // The renderer wrote the failure to the app log, so the block offers Show in Logs, filtered to this project.
    const api = (window as unknown as { api: { logs: { append: ReturnType<typeof vi.fn> }; openDiagnostics: ReturnType<typeof vi.fn> } }).api;
    expect(api.logs.append).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', event: 'changes.read.failed', scope: expect.objectContaining({ project: PROJECT }) }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show in Logs' }));
    expect(api.openDiagnostics).toHaveBeenCalledWith({ levels: ['error', 'warn'], project: { id: PROJECT, name: PROJECT } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    await waitFor(() => expect(getChangeset).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('No changes')).toBeInTheDocument();
  });

  it('writes a failed read to the app log once per distinct reason, and not for a folder that is not a repository', async () => {
    let reason = 'git exited 128';
    const getChangeset = vi.fn(() => Promise.reject(new Error(reason)));
    installApi({ getChangeset });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    await screen.findByRole('alert');
    const api = (window as unknown as { api: { logs: { append: ReturnType<typeof vi.fn> } } }).api;
    const logged = () => api.logs.append.mock.calls.filter(([e]) => (e as { event?: string }).event === 'changes.read.failed');
    expect(logged()).toHaveLength(1);
    const retry = async (): Promise<void> => {
      const calls = getChangeset.mock.calls.length;
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      });
      await waitFor(() => expect(getChangeset.mock.calls.length).toBeGreaterThan(calls));
    };
    await retry();
    expect(logged()).toHaveLength(1);
    reason = 'git exited 129';
    await retry();
    await waitFor(() => expect(logged()).toHaveLength(2));
    reason = 'fatal: not a git repository (or any of the parent directories)';
    await retry();
    expect(logged()).toHaveLength(2);
  });
});

describe('the log scope of a failed read names the location host', () => {
  it('a changeset read that fails at a location on another host is logged against that host', async () => {
    const getChangeset = vi.fn(() => Promise.reject(new Error('git exited 128')));
    const api = installApi({ getChangeset });
    const { useChangesStore } = await loadModules();
    const { localProject, seedProjects, keyAt } = await import('@renderer/testing/locationFixtures');
    const { useHostsStore } = await import('@renderer/hosts/hostsStore');
    useHostsStore.setState({
      hosts: [
        { hostId: 'local', kind: 'local', name: 'This computer', projectIds: [PROJECT], addressFields: null },
        { hostId: 'host-b-id', kind: 'remote', name: 'host-b', projectIds: [], addressFields: { user: 'me', host: 'host-b.example', port: 22 } },
      ] as never,
    });
    seedProjects([localProject(PROJECT, '/repo/main', { mode: 'pinned', hostId: 'host-b-id', root: '/srv/app' })], PROJECT);
    const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(keyAt('/srv/app', 'host-b-id'));
      await useChangesStore.getState().refresh(keyAt('/srv/app', 'host-b-id'));
    });
    const entry = api.logs.append.mock.calls.map(([e]) => e as { event?: string; scope?: Record<string, string> }).find((e) => e.event === 'changes.read.failed');
    expect(entry?.scope).toMatchObject({ project: PROJECT, hostId: 'host-b-id', hostName: 'host-b', host: 'host-b.example' });
  });
});

describe('row context menu', () => {
  it('opens on a context-menu event with exactly the three expected labels', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);

    expect(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: COPY_RELATIVE_LABEL })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: DOWNLOAD_LABEL })).toBeInTheDocument();
    // The copy actions and Download are separate sections.
    const menu = screen.getByRole('menu');
    expect(Array.from(menu.querySelectorAll('[role="menuitem"], [role="separator"]')).map((el) => el.getAttribute('role'))).toEqual([
      'menuitem',
      'menuitem',
      'separator',
      'menuitem',
    ]);
  });

  it('Copy path (relative) copies file.newPath verbatim', async () => {
    installApi();
    const writeText = installClipboard();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('src/new.ts'));
  });

  it('Copy path (fully qualified) copies the path resolved under the active worktree', async () => {
    installApi();
    const writeText = installClipboard();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice(); // default worktree is '/repo/main' (makeWorktree())

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/main/src/new.ts'));
  });

  it('Download calls the saveAs bridge with the row path and the active worktree', async () => {
    const saveAs = vi.fn().mockResolvedValue('/Users/me/Downloads/new.ts');
    installApi({ saveAs });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }));

    await waitFor(() =>
      expect(saveAs).toHaveBeenCalledWith('src/new.ts', {
        worktreePath: '/repo/main',
        projectId: PROJECT,
        suggestedName: 'new.ts',
      }),
    );
  });

  it('disables Download on a deleted row with an explanatory title, leaving both copy actions enabled', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    const row = await screen.findByText(atPath('src/gone.ts'));
    fireEvent.contextMenu(row);

    const download = await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL });
    expect(download).toHaveAttribute('aria-disabled', 'true');
    expect(download).toHaveAttribute('title', DOWNLOAD_UNAVAILABLE_TITLE);
    expect(download).toHaveAccessibleDescription(DOWNLOAD_UNAVAILABLE_TITLE);

    const copyAbsolute = screen.getByRole('menuitem', { name: COPY_ABSOLUTE_LABEL });
    const copyRelative = screen.getByRole('menuitem', { name: COPY_RELATIVE_LABEL });
    expect(copyAbsolute).not.toHaveAttribute('aria-disabled', 'true');
    expect(copyRelative).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('does not change the selection, content selection, or active-row highlight on right-click', async () => {
    installApi();
    const { ChangesPanel, useChangesStore } = await loadModules();
    const { useContentSelection } = await import('@renderer/content');
    render(<ChangesPanel />);
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    const rowEl = row.closest('div')!;
    const classNameBefore = rowEl.className;
    expect(useChangesStore.getState().byLocation[K]!.selectedPath).toBeNull();
    expect(useContentSelection.getState().selectionFor(PROJECT)).toBeNull();

    fireEvent.contextMenu(row);
    // Let the menu open (and any microtasks settle) before asserting nothing moved.
    await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL });

    expect(useChangesStore.getState().byLocation[K]!.selectedPath).toBeNull();
    expect(useContentSelection.getState().selectionFor(PROJECT)).toBeNull();
    expect(rowEl.className).toBe(classNameBefore);
    expect(rowEl.className).not.toMatch(/border-accent/);
  });
});

describe('row menu feedback (D3, a toast since the shared-states package)', () => {
  const toasts = (): HTMLElement => screen.getByRole('region', { name: 'Notifications' });

  it('confirms a successful copy with a toast', async () => {
    installApi();
    const writeText = installClipboard();
    const { ChangesPanel, Toaster } = await loadModules();
    render(
      <>
        <ChangesPanel />
        <Toaster />
      </>,
    );
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('src/new.ts'));
    expect(await within(toasts()).findByRole('status')).toHaveTextContent('Copied relative path');
  });

  it('confirms a completed download with a toast', async () => {
    const saveAs = vi.fn().mockResolvedValue('/Users/me/Downloads/new.ts');
    installApi({ saveAs });
    const { ChangesPanel, Toaster } = await loadModules();
    render(
      <>
        <ChangesPanel />
        <Toaster />
      </>,
    );
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }));

    expect(await within(toasts()).findByRole('status')).toHaveTextContent('Downloaded');
  });

  it('stays silent on a canceled download (saveAs resolves null)', async () => {
    const saveAs = vi.fn().mockResolvedValue(null);
    installApi({ saveAs });
    const { ChangesPanel, Toaster } = await loadModules();
    render(
      <>
        <ChangesPanel />
        <Toaster />
      </>,
    );
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }));

    await waitFor(() => expect(saveAs).toHaveBeenCalled());
    await flush();
    expect(within(toasts()).queryByRole('status')).not.toBeInTheDocument();
  });

  it('stays silent on a failed copy (clipboard write rejects)', async () => {
    installApi();
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { ChangesPanel, Toaster } = await loadModules();
    render(
      <>
        <ChangesPanel />
        <Toaster />
      </>,
    );
    await loadSlice();

    const row = await screen.findByText(atPath('src/new.ts'));
    fireEvent.contextMenu(row);
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('src/new.ts'));
    await flush();
    expect(within(toasts()).queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('worktree selection drives the changeset reload', () => {
  it('drops the selection and reloads the new first worktree when the selection disappears', async () => {
    // makeChangeset stamps worktree '/repo/main'; the selected worktree here is
    // '/repo/A' then '/repo/B', so the changeset.worktree mismatch on the second
    // refresh clears the stale selection (worktree switch), matching the picker.
    const getChangeset = vi.fn().mockResolvedValue(makeChangeset([]));
    const listWorktrees = vi
      .fn()
      .mockResolvedValueOnce([makeWorktree({ path: '/repo/A' })])
      .mockResolvedValueOnce([makeWorktree({ path: '/repo/B' })]); // A no longer present
    installApi({ listWorktrees, getChangeset });
    const { useChangesStore } = await loadModules();
    const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');

    await useWorktreeStore.getState().loadWorktrees(K);
    await useChangesStore.getState().refresh(K);
    expect(useWorktreeStore.getState().byLocation[K]!.activeWorktree).toBe('/repo/A');
    useChangesStore.getState().select(K, 'src/old.ts');

    await useWorktreeStore.getState().loadWorktrees(K); // reload; A gone → B
    await useChangesStore.getState().refresh(K);
    expect(useWorktreeStore.getState().byLocation[K]!.activeWorktree).toBe('/repo/B');
    expect(useChangesStore.getState().byLocation[K]!.selectedPath).toBeNull();
    expect(getChangeset).toHaveBeenLastCalledWith('/repo/B', undefined, PROJECT);
  });

  it('keeps a still-valid selection across reloads', async () => {
    const listWorktrees = vi
      .fn()
      .mockResolvedValue([makeWorktree({ path: '/repo/A' }), makeWorktree({ path: '/repo/B' })]);
    installApi({ listWorktrees, getChangeset: vi.fn().mockResolvedValue(makeChangeset([])) });
    await loadModules();
    const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');

    useWorktreeStore.getState().setWorktree(K, '/repo/B');
    await useWorktreeStore.getState().loadWorktrees(K);
    expect(useWorktreeStore.getState().byLocation[K]!.activeWorktree).toBe('/repo/B');
  });
});

describe('manual refresh (vqyh)', () => {
  it('renders "Refresh changes" and clicking it reloads the active project exactly once', async () => {
    const getChangeset = vi
      .fn()
      .mockResolvedValue(makeChangeset([makeFile({ status: 'modified', newPath: 'src/edit.ts' })]));
    installApi({ getChangeset });
    const { ChangesPanel } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();
    expect(getChangeset).toHaveBeenCalledTimes(1);

    const refresh = screen.getByRole('button', { name: 'Refresh changes' });
    // Consistent with the TerminalPanel/RunPanel
    // precedent: an IconButton whose only child is the shared refresh icon.
    expect(refresh.querySelector('svg[aria-hidden]')).not.toBeNull();
    expect(refresh.textContent).toBe('');
    expect(refresh).toHaveAttribute('title', 'Refresh changes');

    await act(async () => {
      fireEvent.click(refresh);
      // Flush refresh()'s microtasks (getChangeset resolves immediately here —
      // no deferred promise in this test).
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Exactly one additional read landed from the single click — proves
    // refresh(activeId) fired exactly once, not zero or multiple times.
    expect(getChangeset).toHaveBeenCalledTimes(2);
  });

  it('disables "Refresh changes" when there is no active project', async () => {
    installApi();
    const { ChangesPanel } = await loadModules();
    const { useProjectsStore } = await import('@renderer/providerClient');
    render(<ChangesPanel />);
    await loadSlice();
    expect(screen.getByRole('button', { name: 'Refresh changes' })).not.toBeDisabled();

    act(() => {
      useProjectsStore.setState({ activeId: null });
    });

    expect(screen.getByRole('button', { name: 'Refresh changes' })).toBeDisabled();
  });

  it('manual refresh on the same worktree keeps previously rendered rows visible throughout — no flicker', async () => {
    const row = makeFile({ status: 'modified', newPath: 'src/edit.ts' });
    const getChangeset = vi.fn().mockResolvedValue(makeChangeset([row]));
    installApi({ getChangeset });
    const { ChangesPanel, useChangesStore } = await loadModules();
    render(<ChangesPanel />);
    await loadSlice();

    await screen.findByText(atPath('src/edit.ts'));

    // Defer the next read so the click's loading:true window is actually
    // observable while the previous changeset is still held.
    let resolveChangeset!: (c: Changeset) => void;
    getChangeset.mockReturnValueOnce(
      new Promise<Changeset>((r) => {
        resolveChangeset = r;
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Refresh changes' }));

    // Mid-refresh, same worktree: changesStore.refresh() does NOT clear the
    // changeset before the read resolves (changesStore.ts:90-96) — verified
    // here, not assumed. The row must stay visible the whole time, never a
    // blank frame.
    await waitFor(() => {
      expect(useChangesStore.getState().byLocation[K]!.loading).toBe(true);
    });
    expect(screen.getByText(atPath('src/edit.ts'))).toBeInTheDocument();

    resolveChangeset(makeChangeset([row]));

    await waitFor(() => {
      expect(useChangesStore.getState().byLocation[K]!.loading).toBe(false);
    });
    expect(screen.getByText(atPath('src/edit.ts'))).toBeInTheDocument();
  });
});

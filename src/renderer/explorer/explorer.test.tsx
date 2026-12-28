// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { DirEntry } from '@shared/providers/types';
import type { WorktreeRecord } from '@shared/ipc/channels';
import { locationKey } from '@shared/hostProject/keys';
import {
  COPY_ABSOLUTE_LABEL,
  COPY_RELATIVE_LABEL,
  COPY_RELATIVE_UNAVAILABLE_TITLE,
  DOWNLOAD_LABEL,
  DOWNLOAD_DIR_TITLE,
} from '@renderer/files/rowMenu';

// jsdom does not implement scrollIntoView — stub it globally (see
// diagnostics/logViewerBody.test.tsx for the established pattern).
Element.prototype.scrollIntoView = vi.fn();

const PROJECT = 'test-project';
/** The project's home location key: the worktree and Explorer state are keyed by it. */
const K = locationKey('local', '/repo/agent_cockpit');
const WT: WorktreeRecord = {
  path: '/repo/agent_cockpit',
  branch: 'main',
  head: 'abc1234',
  locked: false,
  prunable: false,
  detached: false,
};

const dir = (name: string, isDir = false): DirEntry => ({ name, path: name, isDir });

/** listDir keyed on the read base: `/` returns filesystem-root entries, the
 *  worktree path returns in-project entries (one file, one dir — so both row
 *  kinds are exercised in-project without a second listDir call). */
function makeListDir(): ReturnType<typeof vi.fn> {
  return vi.fn((_dirPath: string, worktreePath?: string) =>
    Promise.resolve(
      worktreePath === '/' ? [dir('etc', true), dir('hostfile')] : [dir('README.md'), dir('src', true)],
    ),
  );
}

function installApi(listDir: ReturnType<typeof vi.fn>, overrides: { saveAs?: ReturnType<typeof vi.fn> } = {}) {
  const api = {
    provider: {
      listWorktrees: vi.fn().mockResolvedValue([WT]),
      listDir,
      readFile: vi.fn().mockResolvedValue({ content: 'x', truncated: false, isBinary: false, sizeBytes: 1 }),
    },
    events: { onWatch: vi.fn(() => () => {}) },
    files: { saveAs: overrides.saveAs ?? vi.fn().mockResolvedValue(null) },
    logs: { append: vi.fn().mockResolvedValue(undefined) },
  };
  (globalThis as unknown as { window: { api: unknown } }).window.api = api;
  return api;
}

/** Stub `navigator.clipboard.writeText`; returns the spy. */
function installClipboard(): ReturnType<typeof vi.fn> {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

async function loadModules() {
  vi.resetModules();
  const { ExplorerPanel } = await import('./ExplorerPanel');
  const { useExplorerStore } = await import('./explorerStore');
  const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');
  const { useContentSelection } = await import('@renderer/content');
  const { Toaster } = await import('@renderer/ui');
  const { localProject, seedProjects } = await import('@renderer/testing/locationFixtures');
  seedProjects([localProject(PROJECT, '/repo/agent_cockpit')], PROJECT);
  return { ExplorerPanel, useExplorerStore, useWorktreeStore, useContentSelection, Toaster };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ExplorerPanel root browsing', () => {
  it('lists the active worktree base and opens files in-project', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore, useContentSelection } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('', '/repo/agent_cockpit', PROJECT));
    fireEvent.click(await screen.findByText('README.md'));
    // No `baseline` here: a plain Explorer open is not a diff-target
    // selection, and forcing a `gitRef: 'HEAD'` read onto RawFile falsely
    // reports a file that only exists in the working tree (never committed)
    // as not found. See ExplorerPanel.tsx's fix comment.
    expect(useContentSelection.getState().selectionFor(PROJECT)).toMatchObject({
      kind: 'file',
      path: 'README.md',
      worktreePath: '/repo/agent_cockpit',
    });
    expect(useContentSelection.getState().selectionFor(PROJECT)?.baseline).toBeUndefined();
  });

  it('lists an agent tab\'s directory outside every worktree, and offers it in the picker', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
      useWorktreeStore.getState().setWorktree(K, '/elsewhere/scratch');
    });

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('', '/elsewhere/scratch', PROJECT));
    expect(screen.getByRole('combobox', { name: 'Worktree' }).textContent).toContain('scratch (agent)');
  });

  it('browsing root lists "/" WITHOUT changing the shared worktree (Changes isolation)', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByText('README.md');

    // The dropdown's onValueChange('/') calls this — drive it directly to avoid
    // Radix portal interaction; the important behavior is the base + isolation.
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('', '/', PROJECT));
    await screen.findByText('hostfile');
    // The shared worktree selection (which also drives Changes) is untouched.
    expect(useWorktreeStore.getState().byLocation[K]?.activeWorktree).toBe('/repo/agent_cockpit');
  });

  it('opens a root file as an absolute external-file (no git diff)', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore, useContentSelection } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    fireEvent.click(await screen.findByText('hostfile'));
    expect(useContentSelection.getState().selectionFor(PROJECT)).toMatchObject({
      kind: 'external-file',
      path: '/hostfile',
      worktreePath: '',
    });
  });

  it('returning to a workspace clears root browsing', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));
    await screen.findByText('hostfile');

    // Selecting a workspace (onValueChange(path)) sets the worktree AND clears root.
    act(() => {
      useWorktreeStore.getState().setWorktree(K, '/repo/agent_cockpit');
      useExplorerStore.getState().setRootBrowse(K, false);
    });

    await screen.findByText('README.md');
    expect(useExplorerStore.getState().isRootBrowse(K)).toBe(false);
  });
});

describe('ExplorerPanel while the project\'s own presence connects', () => {
  const status = (state: string) => ({ state, detail: null });
  async function seed(state: string) {
    const mods = await loadModules();
    const { usePresenceStore } = await import('@renderer/providerClient');
    usePresenceStore.setState({ statuses: { [PROJECT]: status(state) } } as never);
    return { ...mods, usePresenceStore };
  }

  it('lists nothing and shows no error while connecting, then lists once at connected', async () => {
    const listDir = vi.fn(() => Promise.resolve([dir('README.md')]));
    const api = installApi(listDir);
    const { ExplorerPanel, useWorktreeStore, usePresenceStore } = await seed('connecting');
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    expect(screen.getByText('Reading files…')).toBeInTheDocument();
    expect(listDir).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => {
      usePresenceStore.setState({ statuses: { [PROJECT]: status('connected') } } as never);
    });
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(listDir).toHaveBeenCalledTimes(1);
    expect(listDir).toHaveBeenCalledWith('', '/repo/agent_cockpit', PROJECT);
    expect(api.logs.append.mock.calls.filter(([e]) => (e as { event?: string }).event === 'explorer.read.failed')).toHaveLength(0);
  });

  it('with no worktree selection, a listing refused while connecting never leaves an error behind', async () => {
    let connected = false;
    const listDir = vi.fn(() =>
      connected ? Promise.resolve([dir('README.md')]) : Promise.reject(new Error('not connected (helper RPC unavailable)')),
    );
    installApi(listDir);
    const { ExplorerPanel, usePresenceStore } = await seed('connecting');
    render(<ExplorerPanel />);
    await act(async () => {});
    expect(screen.queryByRole('alert')).toBeNull();
    connected = true;
    await act(async () => {
      usePresenceStore.setState({ statuses: { [PROJECT]: status('connected') } } as never);
    });
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('ExplorerPanel states (shared state blocks)', () => {
  it('a folder that could not be listed is an error with its reason and Retry', async () => {
    let fail = true;
    const listDir = vi.fn(() =>
      fail
        ? Promise.reject(new Error("Error invoking remote method 'provider:listDir': Error: permission denied"))
        : Promise.resolve([dir('README.md')]),
    );
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not list the files');
    expect(alert).toHaveTextContent('permission denied');
    expect(alert).not.toHaveTextContent('invoking remote method');
    fail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('writes a failed top-level listing to the app log once per distinct reason', async () => {
    let reason = 'permission denied';
    let fail = true;
    const listDir = vi.fn(() =>
      fail ? Promise.reject(new Error(reason)) : Promise.resolve([dir('README.md')]),
    );
    const api = installApi(listDir);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByRole('alert');
    const logged = () => api.logs.append.mock.calls.filter(([e]) => (e as { event?: string }).event === 'explorer.read.failed');
    expect(logged()).toHaveLength(1);
    // Retry fails the same way: nothing new.
    const calls = listDir.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    await waitFor(() => expect(listDir.mock.calls.length).toBeGreaterThan(calls));
    expect(logged()).toHaveLength(1);
    // A different reason is written.
    reason = 'no such directory';
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    await waitFor(() => expect(logged()).toHaveLength(2));
    // A success forgets it, so the same failure later is written again.
    fail = false;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(await screen.findByText('README.md')).toBeInTheDocument();
    expect(logged()).toHaveLength(2);
    // The same failure after a success is a new occurrence: written again.
    fail = true;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh files' }));
    });
    await waitFor(() => expect(logged()).toHaveLength(3));
  });

  it('an empty folder says so', async () => {
    installApi(vi.fn().mockResolvedValue([]));
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    expect(await screen.findByText('This folder is empty')).toBeInTheDocument();
  });

  it('with no project open, says to open one', async () => {
    installApi(makeListDir());
    const { ExplorerPanel } = await loadModules();
    const { useProjectsStore } = await import('@renderer/providerClient');
    useProjectsStore.setState({ activeId: null });
    render(<ExplorerPanel />);
    expect(screen.getByRole('status')).toHaveTextContent('No project open');
  });
});

describe('row context menu (in-project)', () => {
  it('opens on a file row with the three expected labels', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('README.md'));

    expect(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: COPY_RELATIVE_LABEL })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: DOWNLOAD_LABEL })).toBeInTheDocument();
  });

  it('opens on a directory row with the three expected labels', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('src'));

    expect(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: COPY_RELATIVE_LABEL })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: DOWNLOAD_LABEL })).toBeInTheDocument();
  });

  it('Copy path (relative) copies entry.path verbatim', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const writeText = installClipboard();
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('README.md'));
  });

  it('Copy path (fully qualified) copies the absolute path under the active worktree, and updates when the worktree changes', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const writeText = installClipboard();
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/agent_cockpit/README.md'));

    act(() => useWorktreeStore.getState().setWorktree(K, '/repo/other-worktree'));

    fireEvent.contextMenu(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('/repo/other-worktree/README.md'));
  });

  it('Download calls the saveAs bridge with the row path and the active worktree', async () => {
    const saveAs = vi.fn().mockResolvedValue('/Users/me/Downloads/README.md');
    const listDir = makeListDir();
    installApi(listDir, { saveAs });
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }));

    await waitFor(() =>
      expect(saveAs).toHaveBeenCalledWith('README.md', {
        worktreePath: '/repo/agent_cockpit',
        projectId: PROJECT,
        suggestedName: 'README.md',
      }),
    );
  });

  it('disables Download on a directory row with an explanatory title, leaving both copy actions enabled', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('src'));

    const download = await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL });
    expect(download).toHaveAttribute('aria-disabled', 'true');
    expect(download).toHaveAttribute('title', DOWNLOAD_DIR_TITLE);
    expect(download).toHaveAccessibleDescription(DOWNLOAD_DIR_TITLE);

    const copyAbsolute = screen.getByRole('menuitem', { name: COPY_ABSOLUTE_LABEL });
    const copyRelative = screen.getByRole('menuitem', { name: COPY_RELATIVE_LABEL });
    expect(copyAbsolute).not.toHaveAttribute('aria-disabled', 'true');
    expect(copyRelative).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('right-click on a directory row does not toggle expansion', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    const dirRow = await screen.findByText('src');
    expect(useExplorerStore.getState().isExpanded(K, 'src')).toBe(false);

    fireEvent.contextMenu(dirRow);
    await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }); // let the menu open (and any microtasks settle)

    expect(useExplorerStore.getState().isExpanded(K, 'src')).toBe(false);
    // The children were never listed as a result of the right-click.
    expect(listDir).not.toHaveBeenCalledWith('src', expect.anything());
  });

  it('right-click on a file row does not change the content selection or active-row highlight', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore, useContentSelection } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    const fileRow = await screen.findByText('README.md');
    const rowEl = fileRow.closest('div')!;
    const classNameBefore = rowEl.className;
    expect(useContentSelection.getState().selectionFor(PROJECT)).toBeNull();

    fireEvent.contextMenu(fileRow);
    await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL });

    expect(useContentSelection.getState().selectionFor(PROJECT)).toBeNull();
    expect(rowEl.className).toBe(classNameBefore);
    expect(rowEl.className).not.toMatch(/border-accent/);
  });

  it('right-click does not consume an unrelated pending reveal target', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByText('README.md');

    // A pending reveal target for a file that is not currently mounted, so
    // the (unrelated) scroll-into-view/consume effect never fires on its own.
    act(() => useExplorerStore.getState().reveal(K, 'not-rendered.md'));
    expect(useExplorerStore.getState().revealTarget[K]).toBe('not-rendered.md');

    fireEvent.contextMenu(await screen.findByText('README.md'));
    await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL });

    expect(useExplorerStore.getState().revealTarget[K]).toBe('not-rendered.md');
  });
});

describe('row context menu (root-browse)', () => {
  it('Copy path (fully qualified) copies the root-joined absolute path for a file', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const writeText = installClipboard();
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    fireEvent.contextMenu(await screen.findByText('hostfile'));
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_ABSOLUTE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/hostfile'));
  });

  it('D1: disables Copy path (relative) with an explanatory title for a root-browse file', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    fireEvent.contextMenu(await screen.findByText('hostfile'));

    const relative = await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL });
    expect(relative).toHaveAttribute('aria-disabled', 'true');
    expect(relative).toHaveAttribute('title', COPY_RELATIVE_UNAVAILABLE_TITLE);
    expect(relative).toHaveAccessibleDescription(COPY_RELATIVE_UNAVAILABLE_TITLE);
    // The absolute copy stays enabled.
    expect(screen.getByRole('menuitem', { name: COPY_ABSOLUTE_LABEL })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('D1: disables Copy path (relative) for a root-browse directory too', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    fireEvent.contextMenu(await screen.findByText('etc'));

    const relative = await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL });
    expect(relative).toHaveAttribute('aria-disabled', 'true');
    expect(relative).toHaveAttribute('title', COPY_RELATIVE_UNAVAILABLE_TITLE);
    expect(relative).toHaveAccessibleDescription(COPY_RELATIVE_UNAVAILABLE_TITLE);
  });

  it('Download calls the saveAs bridge with the resolved absolute path for a root-browse file', async () => {
    const saveAs = vi.fn().mockResolvedValue('/Users/me/Downloads/hostfile');
    const listDir = makeListDir();
    installApi(listDir, { saveAs });
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    fireEvent.contextMenu(await screen.findByText('hostfile'));
    fireEvent.click(await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }));

    await waitFor(() =>
      expect(saveAs).toHaveBeenCalledWith('/hostfile', {
        worktreePath: '',
        projectId: PROJECT,
        suggestedName: 'hostfile',
      }),
    );
  });

  it('right-click on a root-browse directory row does not toggle expansion', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    act(() => useExplorerStore.getState().setRootBrowse(K, true));

    const dirRow = await screen.findByText('etc');
    fireEvent.contextMenu(dirRow);
    await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL });

    expect(useExplorerStore.getState().isExpanded(K, 'etc')).toBe(false);
    expect(listDir).not.toHaveBeenCalledWith('etc', expect.anything());
  });
});

describe('row menu feedback (D3, a toast since the shared-states package)', () => {
  const toasts = (): HTMLElement => screen.getByRole('region', { name: 'Notifications' });

  it('confirms a successful copy with a toast', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const writeText = installClipboard();
    const { ExplorerPanel, useWorktreeStore, Toaster } = await loadModules();
    render(
      <>
        <ExplorerPanel />
        <Toaster />
      </>,
    );
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('menuitem', { name: COPY_RELATIVE_LABEL }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('README.md'));
    expect(await within(toasts()).findByRole('status')).toHaveTextContent('Copied relative path');
  });

  it('confirms a completed download with a toast', async () => {
    const saveAs = vi.fn().mockResolvedValue('/Users/me/Downloads/README.md');
    const listDir = makeListDir();
    installApi(listDir, { saveAs });
    const { ExplorerPanel, useWorktreeStore, Toaster } = await loadModules();
    render(
      <>
        <ExplorerPanel />
        <Toaster />
      </>,
    );
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });

    fireEvent.contextMenu(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('menuitem', { name: DOWNLOAD_LABEL }));

    expect(await within(toasts()).findByRole('status')).toHaveTextContent('Downloaded');
  });
});

describe('manual refresh (Refresh files button)', () => {
  it('renders a "Refresh files" IconButton in the Explorer toolbar', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByText('README.md');

    expect(screen.getByRole('button', { name: 'Refresh files' })).toBeInTheDocument();
  });

  it('re-lists every mounted directory exactly once per click, leaves collapsed directories unlisted, shows no loading flash while in flight, and preserves expansion/selection/DOM identity (no remount)', async () => {
    // Per-dirPath fixture: root has a file, an expanded dir (`src`), and a
    // collapsed dir (`docs`) that must stay unlisted throughout. `refreshed`
    // flips once the button is clicked so post-click calls resolve via a
    // controllable (deferred) promise — letting the test inspect the DOM
    // while the refresh is genuinely in flight.
    const initial: Record<string, DirEntry[]> = {
      '': [dir('README.md'), dir('src', true), dir('docs', true)],
      src: [dir('index.ts')],
    };
    const refreshedEntries: Record<string, DirEntry[]> = {
      '': [dir('README.md'), dir('NEW.md'), dir('src', true), dir('docs', true)],
      src: [dir('index.ts'), dir('new-in-src.ts')],
    };
    let refreshed = false;
    const pending: { dirPath: string; resolve: (es: DirEntry[]) => void }[] = [];
    const listDir = vi.fn((dirPath: string, _worktreePath?: string): Promise<DirEntry[]> => {
      if (!refreshed) return Promise.resolve(initial[dirPath] ?? []);
      return new Promise<DirEntry[]>((resolve) => {
        pending.push({ dirPath, resolve });
      });
    });
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore, useContentSelection } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByText('README.md');

    // Expand `src`; leave `docs` collapsed. (Root fires listDir twice before
    // this point — once with `worktreePath: undefined` on first mount, once
    // more when `loadWorktrees` resolves the active worktree — a pre-existing
    // effect-dependency behavior unrelated to this leaf, so the baseline count
    // is captured dynamically below rather than asserted as a literal.)
    fireEvent.click(await screen.findByText('src'));
    await screen.findByText('index.ts');
    expect(listDir).not.toHaveBeenCalledWith('docs', expect.anything());

    // Select README.md so the test can prove the Content-panel selection and
    // active-row highlight survive the refresh (NO REMOUNT), and capture the
    // row's DOM node to prove it's the SAME node afterward, not a re-created one.
    const readmeRow = screen.getByText('README.md').closest('div')!;
    fireEvent.click(screen.getByText('README.md'));
    expect(useContentSelection.getState().selectionFor(PROJECT)).toMatchObject({ path: 'README.md' });
    expect(readmeRow.className).toMatch(/border-accent/);

    const callsBeforeRefresh = listDir.mock.calls.length;
    refreshed = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh files' }));

    // RE-LISTING PROOF: exactly one more listDir call per mounted DirChildren
    // (root + the expanded `src`); still zero for the collapsed `docs`.
    expect(listDir).toHaveBeenCalledTimes(callsBeforeRefresh + 2);
    expect(pending.map((p) => p.dirPath).sort()).toEqual(['', 'src']);
    expect(listDir).not.toHaveBeenCalledWith('docs', expect.anything());

    // NO LOADING FLASH: with the refresh genuinely in flight (the mocked
    // listDir calls above are still unresolved), the previously rendered rows
    // are still on screen — not the "loading…" placeholder — and the README
    // row is the SAME DOM node (NO REMOUNT), not a newly created one.
    expect(screen.queryByText('loading…')).not.toBeInTheDocument();
    expect(screen.getByText('README.md').closest('div')).toBe(readmeRow);
    expect(screen.getByText('index.ts')).toBeInTheDocument();
    // Selection and active-row highlight are untouched mid-flight.
    expect(useContentSelection.getState().selectionFor(PROJECT)).toMatchObject({ path: 'README.md' });
    expect(readmeRow.className).toMatch(/border-accent/);
    // EXPANSION PRESERVED mid-flight: explorerStore's `expanded` set is
    // untouched by the refresh (a re-listing, never a tree reset).
    expect(useExplorerStore.getState().isExpanded(K, 'src')).toBe(true);

    // Resolve the in-flight listings with updated entries.
    await act(async () => {
      pending.forEach(({ dirPath, resolve }) => resolve(refreshedEntries[dirPath]));
    });

    // The new entries from the re-listing are now visible.
    await screen.findByText('NEW.md');
    await screen.findByText('new-in-src.ts');
    // Still expanded, selection/highlight still intact, still the same node.
    expect(useExplorerStore.getState().isExpanded(K, 'src')).toBe(true);
    expect(useContentSelection.getState().selectionFor(PROJECT)).toMatchObject({ path: 'README.md' });
    expect(screen.getByText('README.md').closest('div')).toBe(readmeRow);
  });
});

describe('FileNode scroll-into-view (Row forwardRef, wrapper <div> dropped)', () => {
  it('scrolls the row into view when it becomes the reveal target, using Row itself as the ref target', async () => {
    const listDir = makeListDir();
    installApi(listDir);
    const { ExplorerPanel, useExplorerStore, useWorktreeStore } = await loadModules();
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByText('README.md');

    const scrollSpy = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollSpy.mockClear();

    act(() => useExplorerStore.getState().reveal(K, 'README.md'));

    await waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' }));
    // The store-side reveal target is consumed once scrolled — existing
    // behavior, unaffected by dropping FileNode's wrapper <div>.
    expect(useExplorerStore.getState().revealTarget[K]).toBeNull();
  });
});

describe('Explorer filter, change marks and footer (UX revamp package 13)', () => {
  /** A nested tree, keyed by folder; node_modules is never entered. */
  const TREE: Record<string, DirEntry[]> = {
    '': [
      { name: 'notes', path: 'notes', isDir: true },
      { name: 'src', path: 'src', isDir: true },
      { name: 'node_modules', path: 'node_modules', isDir: true },
      { name: 'README.md', path: 'README.md', isDir: false },
    ],
    notes: [{ name: 'refund-plan.md', path: 'notes/refund-plan.md', isDir: false }],
    src: [
      { name: 'api', path: 'src/api', isDir: true },
      { name: 'main.ts', path: 'src/main.ts', isDir: false },
    ],
    'src/api': [
      { name: 'Refund.ts', path: 'src/api/Refund.ts', isDir: false },
      { name: 'routes.ts', path: 'src/api/routes.ts', isDir: false },
    ],
    node_modules: [{ name: 'refund-lib.js', path: 'node_modules/refund-lib.js', isDir: false }],
  };
  const treeListDir = (): ReturnType<typeof vi.fn> =>
    vi.fn((dirPath: string) => Promise.resolve(TREE[dirPath] ?? []));

  async function setup(listDir = treeListDir()) {
    installApi(listDir);
    const mods = await loadModules();
    const { useChangesStore } = await import('@renderer/changes/changesStore');
    render(<mods.ExplorerPanel />);
    await act(async () => {
      await mods.useWorktreeStore.getState().loadWorktrees(K);
    });
    await screen.findByText('README.md');
    return { ...mods, useChangesStore, listDir };
  }

  const filterTo = (value: string): void => {
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter files' }), { target: { value } });
  };

  it('filters the whole tree, not only open folders, and marks what matched', async () => {
    const { listDir } = await setup();
    const before = listDir.mock.calls.length;
    filterTo('refund');
    const tree = await screen.findByTestId('explorer-filtered-tree');
    await waitFor(() => expect(screen.getByTestId('list-footer')).toHaveTextContent('2 of 5 files match'));
    // Both matches show under their folders, which were never opened; case does not matter.
    expect(within(tree).getByTitle('src/api/Refund.ts')).toBeInTheDocument();
    expect(within(tree).getByTitle('notes/refund-plan.md')).toBeInTheDocument();
    expect(within(tree).getByTitle('src/api')).toBeInTheDocument();
    expect(within(tree).queryByTitle('src/main.ts')).toBeNull();
    expect(within(tree).queryByTitle('README.md')).toBeNull();
    // The matched text is marked in the name.
    const marked = Array.from(tree.querySelectorAll('mark')).map((m) => m.textContent);
    expect(marked).toEqual(['refund', 'Refund']);
    // Skipped folders are not entered, the same as the tree.
    expect(listDir).not.toHaveBeenCalledWith('node_modules', '/repo/agent_cockpit');
    // Every read of the walk is addressed to the Explorer's base.
    expect(listDir.mock.calls.length).toBeGreaterThan(before);
    for (const call of listDir.mock.calls.slice(before)) expect(call[1]).toBe('/repo/agent_cockpit');
  });

  it('a filtered open is a plain file open (no baseline)', async () => {
    const { useContentSelection } = await setup();
    filterTo('routes');
    const tree = await screen.findByTestId('explorer-filtered-tree');
    fireEvent.click(await within(tree).findByTitle('src/api/routes.ts'));
    const sel = useContentSelection.getState().selectionFor(PROJECT);
    expect(sel).toMatchObject({ kind: 'file', path: 'src/api/routes.ts', worktreePath: '/repo/agent_cockpit' });
    expect(sel?.baseline).toBeUndefined();
  });

  it('a filter that matches nothing says so, and Clear filter (or Escape) brings the tree back', async () => {
    await setup();
    filterTo('refnd');
    expect(await screen.findByText('No files match "refnd"')).toBeInTheDocument();
    const field = screen.getByRole('textbox', { name: 'Filter files' });
    field.blur();
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: 'Clear filter' }));
    expect(field).toHaveValue('');
    // The action goes away with the block: the caret is back in the field.
    expect(field).toHaveFocus();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    filterTo('refund');
    await screen.findByTestId('explorer-filtered-tree');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByTestId('explorer-filtered-tree')).toBeNull();
  });

  it("the field's Clear button empties the filter and keeps the caret in the field", async () => {
    await setup();
    filterTo('refund');
    await screen.findByTestId('explorer-filtered-tree');
    const field = screen.getByRole('textbox', { name: 'Filter files' });
    const clear = screen.getAllByRole('button', { name: 'Clear filter' }).find((b) => !b.closest('[role="status"]'))!;
    clear.focus();
    fireEvent.click(clear);
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
    // The button is gone once the field is empty.
    expect(screen.queryByRole('button', { name: 'Clear filter' })).toBeNull();
  });

  it('two projects reading their root (no worktree) never share a filter walk', async () => {
    let releaseOther: () => void = () => {};
    const otherReady = new Promise<void>((r) => {
      releaseOther = r;
    });
    const listDir = vi.fn(async (dirPath: string, _base?: string) => {
      const activeId = useProjectsStoreRef.current?.getState().activeId;
      if (activeId === 'other') {
        await otherReady;
        return dirPath === '' ? [{ name: 'refund-other.md', path: 'refund-other.md', isDir: false }] : [];
      }
      return TREE[dirPath] ?? [];
    });
    useProjectsStoreRef.current = null;
    const api = installApi(listDir);
    // No worktree: both projects read their project root, so the base part of the walk's key is
    // the same for both and only the project id tells the walks apart.
    api.provider.listWorktrees = vi.fn().mockResolvedValue([]);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    useProjectsStoreRef.current = (await import('@renderer/providerClient')).useProjectsStore;
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(K);
    });
    expect(useWorktreeStore.getState().byLocation[K]?.activeWorktree ?? null).toBeNull();
    await screen.findByText('README.md');
    filterTo('refund');
    await waitFor(() => expect(screen.getByTestId('list-footer')).toHaveTextContent('2 of 5 files match'));
    for (const call of listDir.mock.calls) expect(call[1]).toBeUndefined();

    act(() => useProjectsStoreRef.current!.setState({ activeId: 'other' }));
    expect(screen.queryByTestId('explorer-filtered-tree')).toBeNull();
    expect(screen.getByText('Searching files…')).toBeInTheDocument();
    await act(async () => {
      releaseOther();
      await otherReady;
    });
    await waitFor(() => expect(screen.getByTestId('list-footer')).toHaveTextContent('1 of 1 file match'));
    const tree = screen.getByTestId('explorer-filtered-tree');
    expect(within(tree).getByTitle('refund-other.md')).toBeInTheDocument();
    expect(within(tree).queryByTitle('src/api/Refund.ts')).toBeNull();
  });

  it('marks changed files and the folders holding them from the changeset of the same worktree', async () => {
    const { useChangesStore, useExplorerStore } = await setup();
    const changeset = {
      worktree: '/repo/agent_cockpit',
      baseline: 'HEAD',
      baselineKind: 'HEAD' as const,
      generatedAt: new Date().toISOString(),
      files: [
        { status: 'added' as const, oldPath: null, newPath: 'src/api/Refund.ts', isBinary: false, isGenerated: false, sizeBytes: null, staged: false },
        { status: 'modified' as const, oldPath: null, newPath: 'README.md', isBinary: false, isGenerated: false, sizeBytes: null, staged: false },
      ],
    };
    act(() =>
      useChangesStore.setState({
        byLocation: {
          [K]: { baseline: undefined, changeset, loading: false, selectedPath: null, target: 'head', branchPoint: undefined, error: null },
        },
      }),
    );
    const readmeRow = screen.getByTitle('README.md');
    expect(within(readmeRow).getByLabelText('Modified')).toHaveTextContent('M');
    expect(within(screen.getByTitle('src')).getByRole('img', { name: 'Contains changes' })).toBeInTheDocument();
    expect(within(screen.getByTitle('notes')).queryByRole('img', { name: 'Contains changes' })).toBeNull();
    act(() => useExplorerStore.getState().toggle(K, 'src'));
    expect(within(await screen.findByTitle('src/api')).getByRole('img', { name: 'Contains changes' })).toBeInTheDocument();
    expect(screen.getByTestId('list-footer')).toHaveTextContent('2 files changed');

    // A changeset of another worktree marks nothing here.
    act(() =>
      useChangesStore.setState((s) => ({
        byLocation: { [K]: { ...s.byLocation[K]!, changeset: { ...changeset, worktree: '/repo/other' } } },
      })),
    );
    expect(within(screen.getByTitle('README.md')).queryByLabelText('Modified')).toBeNull();
    expect(screen.queryByRole('img', { name: 'Contains changes' })).toBeNull();
  });

  it('a filter on another project never shows the first project\'s files, even before its own walk lists anything', async () => {
    let releaseOther: () => void = () => {};
    const otherReady = new Promise<void>((r) => {
      releaseOther = r;
    });
    const listDir = vi.fn(async (dirPath: string, _base?: string) => {
      const activeId = useProjectsStoreRef.current?.getState().activeId;
      if (activeId === 'other') {
        await otherReady;
        return dirPath === '' ? [{ name: 'refund-other.md', path: 'refund-other.md', isDir: false }] : [];
      }
      return TREE[dirPath] ?? [];
    });
    useProjectsStoreRef.current = null;
    await setup(listDir);
    useProjectsStoreRef.current = (await import('@renderer/providerClient')).useProjectsStore;
    filterTo('refund');
    await waitFor(() => expect(screen.getByTestId('list-footer')).toHaveTextContent('2 of 5 files match'));
    act(() => useProjectsStoreRef.current!.setState({ activeId: 'other' }));
    // The other project's walk has listed nothing yet: the first project's matches are already gone.
    expect(screen.queryByTestId('explorer-filtered-tree')).toBeNull();
    expect(screen.getByText('Searching files…')).toBeInTheDocument();
    await act(async () => {
      releaseOther();
      await otherReady;
    });
    await waitFor(() => expect(screen.getByTestId('list-footer')).toHaveTextContent('1 of 1 file match'));
    const tree = screen.getByTestId('explorer-filtered-tree');
    expect(within(tree).queryByTitle('src/api/Refund.ts')).toBeNull();
    expect(within(tree).getByTitle('refund-other.md')).toBeInTheDocument();
  });
});

/** The projects store of the current module graph (each test resets modules). */
const useProjectsStoreRef: {
  current: typeof import('@renderer/providerClient').useProjectsStore | null;
} = { current: null };

describe('the log scope of a failed listing names the location host', () => {
  it('a listing that fails at a location on another host is logged against that host, not the project folder host', async () => {
    const listDir = vi.fn(() => Promise.reject(new Error('permission denied')));
    const api = installApi(listDir);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ExplorerPanel, useWorktreeStore } = await loadModules();
    const { localProject, seedProjects, keyAt } = await import('@renderer/testing/locationFixtures');
    const { useHostsStore } = await import('@renderer/hosts/hostsStore');
    useHostsStore.setState({
      hosts: [
        { hostId: 'local', kind: 'local', name: 'This computer', projectIds: [PROJECT], addressFields: null },
        { hostId: 'host-b-id', kind: 'remote', name: 'host-b', projectIds: [], addressFields: { user: 'me', host: 'host-b.example', port: 22 } },
      ] as never,
    });
    seedProjects([localProject(PROJECT, '/repo/agent_cockpit', { mode: 'pinned', hostId: 'host-b-id', root: '/srv/app' })], PROJECT);
    const { applyScopeStatus } = await import('@renderer/windows/scopeStatusStore');
    applyScopeStatus({
      scopeId: `${PROJECT}\u0000host-b-id`,
      projectId: PROJECT,
      hostId: 'host-b-id',
      status: { state: 'connected', since: 't' } as never,
    });
    render(<ExplorerPanel />);
    await act(async () => {
      await useWorktreeStore.getState().loadWorktrees(keyAt('/srv/app', 'host-b-id'));
    });
    await screen.findByRole('alert');
    const entry = api.logs.append.mock.calls.map(([e]) => e as { event?: string; scope?: Record<string, string> }).find((e) => e.event === 'explorer.read.failed');
    expect(entry?.scope).toMatchObject({ project: PROJECT, hostId: 'host-b-id', hostName: 'host-b', host: 'host-b.example' });
  });
});

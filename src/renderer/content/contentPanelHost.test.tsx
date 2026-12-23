// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor, cleanup, within } from '@testing-library/react';
import type { ProjectInfo } from '@shared/ipc/channels';
import { useContentSelection } from './selectionStore';
import { useProjectsStore } from '../providerClient';

// Mirror content.test.tsx: the ContentViewer subtree resolves its reads through
// the provider client and window.api, so stub both before importing the host.
const { getFileDiff, getDiffBundle, readFile } = vi.hoisted(() => ({
  getFileDiff: vi.fn(),
  getDiffBundle: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('../providerClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providerClient')>();
  return {
    ...actual,
    agentCockpit: {
      provider: { getFileDiff, getDiffBundle, readFile },
      // The watch hub (src/renderer/watch/hub.ts) reads `agentCockpit.events.
      // onWatch` directly — ContentViewer's manual-refresh staleness
      // subscription (local_repo_explorer-r97u) needs this to exist even
      // though this suite never dispatches a synthetic watch event.
      events: { onWatch: vi.fn().mockReturnValue(() => {}) },
    },
  };
});

(globalThis as unknown as { window: Window }).window ??= globalThis as unknown as Window;
(window as unknown as { api: unknown }).api = {
  provider: { getFileDiff, getDiffBundle, readFile },
};

// Import the real host (renders the real ContentViewer subtree) after the shims.
import { ContentPanelHost } from '../workspace/panels';

const SAMPLE_DIFF = [
  '--- a/file.ts',
  '+++ b/file.ts',
  '@@ -1,2 +1,3 @@',
  ' const a = 1;',
  '+const ADDED = 2;',
  ' const c = 3;',
  '',
].join('\n');

// ContentPanelHost only reads `activeId`; project record shape is otherwise
// irrelevant to rendering, so a minimal cast keeps the fixture focused.
const PROJECTS = [
  { id: 'p1', connection: { kind: 'local', rootPath: '/repo/p1' } },
  { id: 'p2', connection: { kind: 'local', rootPath: '/repo/p2' } },
] as unknown as ProjectInfo[];

function setActive(id: string | null): void {
  act(() => {
    useProjectsStore.setState({ activeId: id, projects: PROJECTS });
  });
}

// The strip of open files (the viewer's own mode switcher also uses role=tab).
const fileTabs = (): HTMLElement[] =>
  within(screen.getByRole('tablist', { name: 'Open files' })).getAllByRole('tab');

function select(projectId: string, path: string, kind: 'change' | 'file', baseline?: string): void {
  act(() => {
    useContentSelection
      .getState()
      .select(projectId, { path, worktreePath: '', kind, ...(baseline ? { baseline } : {}) });
  });
}

beforeEach(() => {
  getFileDiff.mockReset();
  getDiffBundle.mockReset();
  readFile.mockReset();
  getFileDiff.mockResolvedValue(SAMPLE_DIFF);
  getDiffBundle.mockResolvedValue({ patch: SAMPLE_DIFF, oldContent: null, newContent: null });
  readFile.mockResolvedValue({
    content: '# Title\n\nbody',
    truncated: false,
    isBinary: false,
    sizeBytes: 13,
  });
  useContentSelection.getState().resetAll();
  useProjectsStore.setState({ activeId: null, projects: [] });
});

afterEach(() => {
  cleanup();
  useContentSelection.getState().resetAll();
  useProjectsStore.setState({ activeId: null, projects: [] });
});

describe('ContentPanelHost (store -> panel reactivity)', () => {
  it('shows the empty state with an active project but no selection', () => {
    setActive('p1');
    render(<ContentPanelHost />);
    expect(screen.getByText('No file selected')).toBeInTheDocument();
  });

  it('reactively renders content when a selection is added for the active project', async () => {
    setActive('p1');
    render(<ContentPanelHost />);
    expect(screen.getByText('No file selected')).toBeInTheDocument();

    // This is the regression: without a reactive subscription the panel never
    // re-renders after the selection write and stays on "No file selected".
    select('p1', 'a.ts', 'change', 'HEAD');

    await waitFor(() => expect(screen.queryByText('No file selected')).not.toBeInTheDocument());
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'a.ts', 'HEAD', 'p1'));
  });

  it('shows each project its own selection and restores on switch-back', async () => {
    select('p1', 'p1-file.ts', 'change', 'HEAD'); // .ts change -> diff -> getDiffBundle
    select('p2', 'p2-readme.md', 'file'); // .md file -> rendered -> readFile

    setActive('p1');
    render(<ContentPanelHost />);
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'p1-file.ts', 'HEAD', 'p1'));

    // Switch to p2 -> p2's own selection (markdown renders the working-tree
    // source, so readFile is called for the p2 path). The diff is also fetched
    // for p2's path (it drives markdown change callouts), confirming the panel
    // reacted to the active-project switch rather than retaining p1's content.
    getDiffBundle.mockClear();
    readFile.mockClear();
    setActive('p2');
    await waitFor(() =>
      // Read at p2's home, named in the request (never main's ambient project).
      expect(readFile.mock.calls.some((c) => c[0] === 'p2-readme.md' && c[2] === 'p2')).toBe(true),
    );
    expect(getDiffBundle).not.toHaveBeenCalledWith('', 'p1-file.ts', 'HEAD', 'p1');

    // Switch back to p1 -> p1's selection is restored.
    getDiffBundle.mockClear();
    setActive('p1');
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'p1-file.ts', 'HEAD', 'p1'));
  });

  it('updates the view when a different file is selected under the same project', async () => {
    select('p1', 'first.ts', 'change', 'HEAD');
    setActive('p1');
    render(<ContentPanelHost />);
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'first.ts', 'HEAD', 'p1'));

    getDiffBundle.mockClear();
    select('p1', 'second.ts', 'change', 'HEAD');
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'second.ts', 'HEAD', 'p1'));
  });

  it('opens each file in its own tab and reuses the tab for a file already open', async () => {
    setActive('p1');
    render(<ContentPanelHost />);
    select('p1', 'a.ts', 'change', 'HEAD');
    select('p1', 'b.ts', 'file');
    await waitFor(() => expect(fileTabs()).toHaveLength(2));
    // Re-opening a.ts (here as a plain file, e.g. from a link) reuses its tab.
    select('p1', 'a.ts', 'file');
    expect(fileTabs()).toHaveLength(2);
    const tabs = fileTabs();
    expect(tabs[0]).toHaveTextContent('a.ts');
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    // Label is the filename; the fully-qualified path is on hover.
    expect(tabs[0]).toHaveAttribute('title', '/repo/p1/a.ts');
  });

  it('keeps a previously shown tab mounted so switching back does not reload it', async () => {
    setActive('p1');
    render(<ContentPanelHost />);
    select('p1', 'a.ts', 'change', 'HEAD');
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'a.ts', 'HEAD', 'p1'));
    select('p1', 'b.ts', 'change', 'HEAD');
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalledWith('', 'b.ts', 'HEAD', 'p1'));
    getDiffBundle.mockClear();
    act(() => {
      fileTabs()[0]!.click();
    });
    expect(fileTabs()[0]).toHaveAttribute('aria-selected', 'true');
    // a.ts's viewer (and its mode/zoom/scroll state) was never unmounted.
    expect(getDiffBundle).not.toHaveBeenCalled();
  });

  it('closes tabs, activating a neighbour, and shows the empty state after the last', async () => {
    setActive('p1');
    render(<ContentPanelHost />);
    select('p1', 'a.ts', 'file');
    select('p1', 'b.ts', 'file');
    await waitFor(() => expect(fileTabs()).toHaveLength(2));
    act(() => {
      screen.getByRole('button', { name: 'Close b.ts' }).click();
    });
    expect(fileTabs()).toHaveLength(1);
    expect(fileTabs()[0]).toHaveAttribute('aria-selected', 'true');
    act(() => {
      screen.getByRole('button', { name: 'Close a.ts' }).click();
    });
    expect(screen.getByText('No file selected')).toBeInTheDocument();
  });

  it("shows only the active project's tabs", async () => {
    select('p1', 'only-p1.ts', 'file');
    select('p2', 'only-p2.ts', 'file');
    setActive('p1');
    render(<ContentPanelHost />);
    await waitFor(() => expect(fileTabs()).toHaveLength(1));
    expect(fileTabs()[0]!).toHaveTextContent('only-p1.ts');
    setActive('p2');
    await waitFor(() => expect(fileTabs()[0]!).toHaveTextContent('only-p2.ts'));
  });

  it('moves between tabs with the arrow keys and closes the focused tab with Delete', async () => {
    setActive('p1');
    render(<ContentPanelHost />);
    select('p1', 'a.ts', 'file');
    select('p1', 'b.ts', 'file');
    await waitFor(() => expect(fileTabs()).toHaveLength(2));
    // b.ts is in front; ArrowLeft wraps/moves to a.ts, ArrowRight comes back.
    act(() => {
      fireEvent.keyDown(fileTabs()[1]!, { key: 'ArrowLeft' });
    });
    expect(fileTabs()[0]).toHaveAttribute('aria-selected', 'true');
    act(() => {
      fireEvent.keyDown(fileTabs()[0]!, { key: 'ArrowRight' });
    });
    expect(fileTabs()[1]).toHaveAttribute('aria-selected', 'true');
    act(() => {
      fireEvent.keyDown(fileTabs()[1]!, { key: 'Delete' });
    });
    expect(fileTabs()).toHaveLength(1);
    expect(fileTabs()[0]).toHaveTextContent('a.ts');
  });
});

describe('content tab context menu (bulk close)', () => {
  const names = (): string[] => fileTabs().map((t) => t.textContent ?? '');
  const open = (i: number): void => {
    act(() => {
      fireEvent.contextMenu(fileTabs()[i]!);
    });
  };
  const choose = (label: string): void => {
    act(() => {
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
    });
  };
  async function fourTabs(): Promise<void> {
    setActive('p1');
    render(<ContentPanelHost />);
    for (const f of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) select('p1', f, 'file');
    await waitFor(() => expect(fileTabs()).toHaveLength(4));
  }

  it('right-click shows the five items', async () => {
    await fourTabs();
    open(1);
    for (const l of [
      'Close',
      'Close others',
      'Close tabs to the right',
      'Close tabs to the left',
      'Close all',
    ]) {
      expect(await screen.findByRole('menuitem', { name: l })).toBeInTheDocument();
    }
  });

  it('disables items that would close nothing, with a title saying why', async () => {
    await fourTabs();
    open(0);
    const left = await screen.findByRole('menuitem', { name: 'Close tabs to the left' });
    expect(left).toHaveAttribute('data-disabled');
    expect(left).toHaveAttribute('title', 'No tabs to the left');
    expect(screen.getByRole('menuitem', { name: 'Close tabs to the right' })).not.toHaveAttribute(
      'data-disabled',
    );
    act(() => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    });
    await waitFor(() => expect(screen.queryByRole('menuitem')).toBeNull());
    open(3);
    const right = await screen.findByRole('menuitem', { name: 'Close tabs to the right' });
    expect(right).toHaveAttribute('data-disabled');
    expect(right).toHaveAttribute('title', 'No tabs to the right');
  });

  it('disables Close others with a single tab', async () => {
    setActive('p1');
    render(<ContentPanelHost />);
    select('p1', 'a.ts', 'file');
    await waitFor(() => expect(fileTabs()).toHaveLength(1));
    open(0);
    const others = await screen.findByRole('menuitem', { name: 'Close others' });
    expect(others).toHaveAttribute('data-disabled');
    expect(others).toHaveAttribute('title', 'No other tabs are open');
  });

  it('Close others keeps the right-clicked tab and makes it active', async () => {
    await fourTabs(); // d.ts active
    open(1);
    await screen.findByRole('menuitem', { name: 'Close others' });
    choose('Close others');
    expect(names()).toEqual(['b.ts']);
    expect(fileTabs()[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('Close tabs to the right / left are relative to the right-clicked tab', async () => {
    await fourTabs();
    open(1);
    await screen.findByRole('menuitem', { name: 'Close tabs to the right' });
    choose('Close tabs to the right');
    expect(names()).toEqual(['a.ts', 'b.ts']);
    expect(fileTabs()[1]).toHaveAttribute('aria-selected', 'true');
    open(1);
    await screen.findByRole('menuitem', { name: 'Close tabs to the left' });
    choose('Close tabs to the left');
    expect(names()).toEqual(['b.ts']);
  });

  const KEY_P1 = 'agent-cockpit:content-tabs:v1:p1';
  /** In-memory localStorage that records every write to a key (set or remove). */
  function stubStorage(): { mem: Map<string, string>; writes: string[] } {
    const mem = new Map<string, string>();
    const writes: string[] = [];
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        writes.push(k);
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        writes.push(k);
        mem.delete(k);
      },
      key: (i: number) => [...mem.keys()][i] ?? null,
      get length() {
        return mem.size;
      },
    });
    return { mem, writes };
  }

  it('Close all shows the empty state and persists the empty slice (key removed)', async () => {
    const { mem } = stubStorage();
    await fourTabs();
    expect(mem.has(KEY_P1)).toBe(true);
    open(2);
    await screen.findByRole('menuitem', { name: 'Close all' });
    choose('Close all');
    expect(screen.getByText('No file selected')).toBeInTheDocument();
    expect(mem.has(KEY_P1)).toBe(false);
    vi.unstubAllGlobals();
  });

  it('a bulk close performs exactly one store update / persist, not one per tab', async () => {
    const { writes } = stubStorage();
    await fourTabs();
    writes.length = 0;
    open(1);
    await screen.findByRole('menuitem', { name: 'Close others' });
    choose('Close others'); // closes 3 tabs
    expect(writes.filter((k) => k === KEY_P1)).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  it('persists the remaining tabs and leaves other projects untouched', async () => {
    const { mem } = stubStorage();
    select('p2', 'other.ts', 'file');
    await fourTabs();
    open(1);
    await screen.findByRole('menuitem', { name: 'Close others' });
    choose('Close others');
    const stored = JSON.parse(mem.get(KEY_P1) ?? '{}');
    expect(stored.tabs.map((t: { id: string }) => t.id)).toEqual(['/repo/p1/b.ts']);
    expect(stored.activeId).toBe('/repo/p1/b.ts');
    setActive('p2');
    await waitFor(() => expect(names()).toEqual(['other.ts']));
    vi.unstubAllGlobals();
  });

  it('plain Close from the menu closes only that tab', async () => {
    await fourTabs();
    open(0);
    await screen.findByRole('menuitem', { name: 'Close' });
    choose('Close');
    expect(names()).toEqual(['b.ts', 'c.ts', 'd.ts']);
  });
});

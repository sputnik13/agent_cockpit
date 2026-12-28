// @vitest-environment jsdom
/**
 * A Content tab whose read fails never spins for good. A tab at a location away from the
 * project's home that main no longer serves (its agent window closed) says which directory is not available and
 * offers a way out; a failed read at the home says it failed. Both used to leave the loading spinner up forever,
 * because the read promises had no `.catch`.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import type { ContentSelection } from './selectionStore';
import { useContentSelection, selectTabs } from './selectionStore';
import { tabIdFor } from './tabState';
import { useSettingsStore } from '@renderer/settings/settingsStore';
import { DEFAULT_SETTINGS } from '@shared/settings';

const { getDiffBundle, locationDiffBundle, readFile, locationReadFile, saveAs, locationSaveAs, project, watchHandlers } = vi.hoisted(() => ({
  watchHandlers: [] as Array<(e: unknown) => void>,
  getDiffBundle: vi.fn(),
  locationDiffBundle: vi.fn(),
  readFile: vi.fn(),
  locationReadFile: vi.fn(),
  saveAs: vi.fn(),
  locationSaveAs: vi.fn(),
  project: { id: 'p1', name: 'repo', connection: { kind: 'local', rootPath: '/repo' } },
}));

vi.mock('../providerClient', () => ({
  agentCockpit: {
    provider: { getDiffBundle, readFile, readFileBytes: vi.fn() },
    location: { getDiffBundle: locationDiffBundle, readFile: locationReadFile, readFileBytes: vi.fn(), saveAs: locationSaveAs },
    events: {
      onWatch: (h: (e: unknown) => void) => {
        watchHandlers.push(h);
        return () => void watchHandlers.splice(watchHandlers.indexOf(h), 1);
      },
    },
    files: { saveAs },
    notes: { list: vi.fn().mockResolvedValue([]), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
  },
  useProjectsStore: Object.assign(
    (sel: (s: { activeId: string | null; projects: unknown[] }) => unknown) =>
      sel({ activeId: 'p1', projects: [project] }),
    { getState: () => ({ activeId: 'p1', projects: [project] }) },
  ),
  selectActiveProject: () => project,
}));

(globalThis as unknown as { window: Window }).window ??= globalThis as unknown as Window;
(window as unknown as { api: unknown }).api = {
  provider: { getDiffBundle, readFile, readFileBytes: vi.fn() },
  settings: { set: vi.fn(async () => useSettingsStore.getState().settings) },
};

import { ContentViewer } from './ContentViewer';

const AWAY = { hostId: 'local', root: '/agent-dir' };
/** Main's typed refusal as it reaches the renderer (Electron passes the message on). */
const REFUSED = new Error("Error invoking remote method 'location:get-diff-bundle': Error: location refused: no record names /agent-dir");

function awaySelection(): ContentSelection {
  return { path: 'src/a.ts', worktreePath: '', kind: 'change', location: AWAY };
}

afterEach(() => {
  cleanup();
  useContentSelection.getState().resetAll();
  useSettingsStore.setState({ settings: DEFAULT_SETTINGS });
  vi.clearAllMocks();
});

describe('a Content tab whose read fails', () => {
  it('at a location main no longer serves: names the directory, no spinner, and offers a way out', async () => {
    locationDiffBundle.mockRejectedValue(
      new Error("Error invoking remote method 'location:get-diff-bundle': Error: location refused: no record names /agent-dir"),
    );
    const selection = awaySelection();
    useContentSelection.getState().select('p1', selection);
    render(<ContentViewer selection={selection} />);

    expect(await screen.findByText("This file's directory is not available")).toBeInTheDocument();
    expect(screen.getByText(/src\/a\.ts in \/agent-dir on this computer/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(locationDiffBundle).toHaveBeenCalledWith(AWAY, '', 'src/a.ts', undefined);
    expect(getDiffBundle).not.toHaveBeenCalled();
  });

  it('"Close tab" closes the location tab (the host-named id)', async () => {
    locationDiffBundle.mockRejectedValue(REFUSED);
    const selection = awaySelection();
    useContentSelection.getState().select('p1', selection);
    const id = tabIdFor(selection, project as never);
    expect(id).toBe('local|/agent-dir/src/a.ts');
    render(<ContentViewer selection={selection} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Close tab' }));
    expect(selectTabs('p1')(useContentSelection.getState()).tabs).toEqual([]);
  });

  it('"Open in the project folder" replaces the tab with the same path in the project folder', async () => {
    locationDiffBundle.mockRejectedValue(REFUSED);
    const selection = awaySelection();
    useContentSelection.getState().select('p1', selection);
    render(<ContentViewer selection={selection} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Open in the project folder' }));
    const { tabs, activeId } = selectTabs('p1')(useContentSelection.getState());
    expect(tabs).toHaveLength(1);
    expect(tabs[0].selection.location).toBeUndefined();
    expect(tabs[0].selection).toMatchObject({ path: 'src/a.ts', worktreePath: '', kind: 'change' });
    expect(activeId).toBe(tabs[0].id);
    expect(tabs[0].id).toBe('/repo/src/a.ts');
  });

  it('at a location whose host is down (host-not-connected, kind kept): the unavailable state too', async () => {
    locationDiffBundle.mockRejectedValue(Object.assign(new Error('host not connected: h1'), { kind: 'host-not-connected' }));
    const selection = awaySelection();
    render(<ContentViewer selection={selection} />);
    expect(await screen.findByText("This file's directory is not available")).toBeInTheDocument();
  });

  it('at a location that is not a git repository: a failed diff never replaces the tab; Raw reads the file there', async () => {
    locationDiffBundle.mockRejectedValue(
      new Error("Error invoking remote method 'location:get-diff-bundle': Error: fatal: not a git repository (or any of the parent directories): .git"),
    );
    locationReadFile.mockResolvedValue({ path: 'notes.md', content: 'hello from the agent directory', sizeBytes: 30, truncated: false });
    const selection: ContentSelection = { path: 'notes.txt', worktreePath: '', kind: 'file', location: AWAY };
    render(<ContentViewer selection={selection} />);

    expect(await screen.findByText(/hello from the agent directory/)).toBeInTheDocument();
    expect(screen.queryByText("This file's directory is not available")).not.toBeInTheDocument();
    expect(locationReadFile).toHaveBeenCalledWith(AWAY, 'notes.txt', expect.objectContaining({ worktreePath: '' }));
    expect(readFile).not.toHaveBeenCalled();
  });

  it("a Markdown file's own source read refused at a location: the unavailable state, not the source's error", async () => {
    // The diff answers; only the source read that Rendered Markdown hoists is refused (the refusal is read per source).
    locationDiffBundle.mockResolvedValue({ patch: '', oldContent: null, newContent: null });
    locationReadFile.mockRejectedValue(
      new Error("Error invoking remote method 'location:read-file': Error: location refused: no record names /agent-dir"),
    );
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, contentMode: 'rendered' } });
    render(<ContentViewer selection={{ path: 'notes.md', worktreePath: '', kind: 'file', location: AWAY }} />);

    expect(await screen.findByText("This file's directory is not available")).toBeInTheDocument();
    expect(screen.getByText(/notes\.md in \/agent-dir on this computer/)).toBeInTheDocument();
  });

  it("a Markdown file's source read that fails for another reason at a location is not the unavailable state", async () => {
    locationDiffBundle.mockResolvedValue({ patch: '', oldContent: null, newContent: null });
    locationReadFile.mockRejectedValue(new Error('helper unavailable'));
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, contentMode: 'rendered' } });
    render(<ContentViewer selection={{ path: 'notes.md', worktreePath: '', kind: 'file', location: AWAY }} />);

    await waitFor(() => expect(locationReadFile).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.queryByText("This file's directory is not available")).not.toBeInTheDocument();
  });

  it('at the home: says the diff could not be read instead of spinning', async () => {
    getDiffBundle.mockRejectedValue(new Error('helper unavailable'));
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS } });
    const selection: ContentSelection = { path: 'src/a.ts', worktreePath: '', kind: 'change' };
    render(<ContentViewer selection={selection} />);

    expect(await screen.findByText('Could not read the diff')).toBeInTheDocument();
    expect(screen.queryByText("This file's directory is not available")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
  });
  it('a plain file open whose read fails says so (RawFile) instead of spinning', async () => {
    readFile.mockRejectedValue(new Error('helper unavailable'));
    getDiffBundle.mockResolvedValue({ patch: '', oldContent: null, newContent: null });
    const selection: ContentSelection = { path: 'src/a.ts', worktreePath: '', kind: 'file' };
    render(<ContentViewer selection={selection} />);

    expect(await screen.findByText(/Could not read the file: .*helper unavailable/)).toBeInTheDocument();
  });
});

describe('Download after a failed diff', () => {
  it('stays available when the diff failed for a reason other than a refusal (the file may be there; a failed export says so)', async () => {
    // At the home a deleted file whose diff also failed gets the same: nothing here can tell it was deleted,
    // and the export's own failure toast is the honest answer.
    getDiffBundle.mockRejectedValue(new Error('helper unavailable'));
    saveAs.mockResolvedValue(null);
    render(<ContentViewer selection={{ path: 'src/a.ts', worktreePath: '', kind: 'change' }} />);

    expect(await screen.findByText('Could not read the diff')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Download file…' });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(saveAs).toHaveBeenCalledWith('src/a.ts', expect.objectContaining({ projectId: 'p1' }));
  });

  it('at a location whose diff failed (not a git repository): Download goes through the location', async () => {
    locationDiffBundle.mockRejectedValue(new Error('fatal: not a git repository (or any of the parent directories): .git'));
    locationReadFile.mockResolvedValue({ path: 'notes.txt', content: 'x', sizeBytes: 1, truncated: false });
    locationSaveAs.mockResolvedValue(null);
    render(<ContentViewer selection={{ path: 'notes.txt', worktreePath: '', kind: 'file', location: AWAY }} />);

    const button = await screen.findByRole('button', { name: 'Download file…' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(locationSaveAs).toHaveBeenCalledWith(AWAY, 'notes.txt', expect.anything());
  });
});

describe('tabIdFor at a location', () => {
  it('a location tab and the home tab for the same path are distinct, also with no worktree selected', () => {
    const home: ContentSelection = { path: 'src/a.ts', worktreePath: '', kind: 'change' };
    const sameRootAway: ContentSelection = { ...home, location: { hostId: 'local', root: '/repo' } };
    expect(tabIdFor(home, project as never)).toBe('/repo/src/a.ts');
    expect(tabIdFor(sameRootAway, project as never)).toBe('local|/repo/src/a.ts');
    // A cold away slice has no worktree: the id resolves against the location's root, never the home's.
    expect(tabIdFor(awaySelection(), project as never)).toBe('local|/agent-dir/src/a.ts');
  });
});

describe('the stale mark of a Content tab at a location', () => {
  const STALE = 'Changed on disk — click Refresh to reload';
  const fire = (paths: string[], at?: { hostId: string; root: string }): void => {
    for (const h of [...watchHandlers]) h({ projectId: 'p1', ...(at ?? {}), event: { paths, at: String(Math.random()) } });
  };

  it('is set only by a change watched at that location, never by the same path at the home', async () => {
    locationDiffBundle.mockResolvedValue({ patch: '', oldContent: null, newContent: null });
    locationReadFile.mockResolvedValue({ path: 'src/a.ts', content: 'x', sizeBytes: 1, truncated: false });
    render(<ContentViewer selection={{ path: 'src/a.ts', worktreePath: '', kind: 'file', location: AWAY }} />);
    await waitFor(() => expect(locationDiffBundle).toHaveBeenCalled());
    // The home's watch (tagged with the home, or untagged from an older main): another directory's file.
    act(() => fire(['src/a.ts'], { hostId: 'local', root: '/repo' }));
    act(() => fire(['src/a.ts']));
    expect(screen.queryByTitle(STALE)).not.toBeInTheDocument();
    act(() => fire(['src/a.ts'], { hostId: 'local', root: '/agent-dir/' }));
    expect(screen.getByTitle(STALE)).toBeInTheDocument();
  });

  it('a home tab is not marked by the same path changing at another location', async () => {
    getDiffBundle.mockResolvedValue({ patch: '', oldContent: null, newContent: null });
    readFile.mockResolvedValue({ path: 'src/a.ts', content: 'x', sizeBytes: 1, truncated: false });
    render(<ContentViewer selection={{ path: 'src/a.ts', worktreePath: '', kind: 'file' }} />);
    await waitFor(() => expect(getDiffBundle).toHaveBeenCalled());
    act(() => fire(['src/a.ts'], AWAY));
    expect(screen.queryByTitle(STALE)).not.toBeInTheDocument();
    act(() => fire(['src/a.ts'], { hostId: 'local', root: '/repo' }));
    expect(screen.getByTitle(STALE)).toBeInTheDocument();
  });
});

// @vitest-environment jsdom
/**
 * The folder each terminal on the project folder's host was started in, as the renderer holds it
 * (./terminalFoldersStore.ts): main's memory by project, kept when a read fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshTerminalFolders, selectTerminalFolders, useTerminalFoldersStore } from './terminalFoldersStore';

const terminalFolders = vi.fn(async (_projectId: string): Promise<unknown> => ({ t1: '/work/api' }));
const foldersOf = (projectId: string) => selectTerminalFolders(projectId)(useTerminalFoldersStore.getState());

beforeEach(() => {
  terminalFolders.mockReset();
  terminalFolders.mockResolvedValue({ t1: '/work/api' });
  (window as unknown as { api: unknown }).api = { windows: { terminalFolders } };
  useTerminalFoldersStore.setState({ byProject: {} });
});
afterEach(() => {
  delete (window as unknown as { api?: unknown }).api;
});

describe('terminal folders in the renderer', () => {
  it('reads the named project and keeps its folders by pane key', async () => {
    await expect(refreshTerminalFolders('p1')).resolves.toEqual({ t1: '/work/api' });
    expect(terminalFolders).toHaveBeenCalledWith('p1');
    expect(foldersOf('p1')).toEqual({ t1: '/work/api' });
    expect(foldersOf('p2')).toEqual({});
  });

  it('a read that fails, or answers no folders, leaves what was known', async () => {
    await refreshTerminalFolders('p1');
    terminalFolders.mockRejectedValueOnce(new Error('gone'));
    await expect(refreshTerminalFolders('p1')).resolves.toBeNull();
    terminalFolders.mockResolvedValueOnce(null);
    await expect(refreshTerminalFolders('p1')).resolves.toBeNull();
    expect(foldersOf('p1')).toEqual({ t1: '/work/api' });
  });

  it('a bridge without the call reads nothing', async () => {
    (window as unknown as { api: unknown }).api = { windows: {} };
    await expect(refreshTerminalFolders('p1')).resolves.toBeNull();
    expect(foldersOf('p1')).toEqual({});
  });

  it('an unchanged answer keeps the same object, so nothing re-renders for it', async () => {
    await refreshTerminalFolders('p1');
    const before = useTerminalFoldersStore.getState().byProject;
    await refreshTerminalFolders('p1');
    expect(useTerminalFoldersStore.getState().byProject).toBe(before);
    terminalFolders.mockResolvedValueOnce({ t1: '/work/api', t2: '/work/web' });
    await refreshTerminalFolders('p1');
    expect(foldersOf('p1')).toEqual({ t1: '/work/api', t2: '/work/web' });
  });

  it('a project with no entry reads as one stable empty map, and a removed project is forgotten', async () => {
    expect(foldersOf('p9')).toBe(foldersOf('p8'));
    await refreshTerminalFolders('p1');
    useTerminalFoldersStore.getState().evict('p1');
    expect(foldersOf('p1')).toEqual({});
  });
});

// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ResolvedPath } from '@shared/providers/types';

// `agentCockpit` captures `window.api` at import time, so install the fake
// bridge before the modules under test import it.
const api = vi.hoisted(() => {
  const provider = { resolvePath: vi.fn() };
  (globalThis as unknown as { window: { api: unknown } }).window.api = { provider };
  return { provider };
});

import { linkPathFor, openLinkTarget } from './openLinkTarget';
import { useContentSelection } from '../content';
import { useExplorerStore } from '../explorer/explorerStore';
import { keyAt, localProject, seedProjects } from '../testing/locationFixtures';

const PID = 'p1';
/** The project's home location key: a revealed path expands the home's Explorer tree. */
const KP = keyAt('/repo');

function resolveTo(r: Partial<ResolvedPath>): void {
  api.provider.resolvePath.mockResolvedValue({
    exists: true,
    isDir: false,
    insideProject: false,
    relPath: null,
    absPath: '/abs/x',
    ...r,
  });
}

beforeEach(() => {
  useContentSelection.getState().resetAll();
  useExplorerStore.setState({ expanded: {}, revealTarget: {} });
  seedProjects([localProject(PID, '/repo')], PID);
  api.provider.resolvePath.mockReset();
  vi.spyOn(window, 'open').mockReturnValue(null);
});

describe('openLinkTarget', () => {
  it('routes a web URL to the OS browser via window.open', async () => {
    await openLinkTarget('https://example.com', { projectId: PID });
    expect(window.open).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
  });

  it('opens an in-project file in the content panel and reveals it in the Explorer', async () => {
    resolveTo({ insideProject: true, relPath: 'src/a.ts', absPath: '/repo/src/a.ts' });
    await openLinkTarget('src/a.ts', { projectId: PID });
    const sel = useContentSelection.getState().selectionFor(PID);
    expect(sel).toMatchObject({ path: 'src/a.ts', kind: 'file' });
    expect(useExplorerStore.getState().revealTarget[KP]).toBe('src/a.ts');
    // ancestor dir expanded
    expect(useExplorerStore.getState().expanded[KP]?.has('src')).toBe(true);
  });

  it('opens an out-of-project file in the content panel only (no reveal)', async () => {
    resolveTo({ insideProject: false, relPath: null, absPath: '/etc/hosts' });
    await openLinkTarget('/etc/hosts', { projectId: PID });
    const sel = useContentSelection.getState().selectionFor(PID);
    expect(sel).toMatchObject({ path: '/etc/hosts', kind: 'external-file' });
    expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
  });

  it('reveals a directory inside the project without a content selection', async () => {
    resolveTo({ exists: true, isDir: true, insideProject: true, relPath: 'src/sub', absPath: '/repo/src/sub' });
    await openLinkTarget('src/sub', { projectId: PID });
    expect(useExplorerStore.getState().revealTarget[KP]).toBe('src/sub');
    expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
  });

  it('is a no-op for a non-existent local path', async () => {
    resolveTo({ exists: false });
    await openLinkTarget('./ghost.txt', { projectId: PID });
    expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
    expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
  });

  it('is a no-op for a local path when there is no active project', async () => {
    await openLinkTarget('/etc/hosts', { projectId: null });
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
  });

  describe('confine (untrusted agent output)', () => {
    const C = { projectId: PID, base: '/repo', confine: true } as const;

    it('refuses a scheme other than file without resolving it', async () => {
      const outcome = await openLinkTarget('vscode://file/repo/a.ts', C);
      expect(outcome).toEqual({ kind: 'refused', target: 'vscode://file/repo/a.ts', reason: 'scheme' });
      expect(api.provider.resolvePath).not.toHaveBeenCalled();
    });

    it('decodes a percent-encoded path and drops a line suffix, but leaves a file URL to the provider', async () => {
      resolveTo({ insideProject: true, relPath: 'my file.ts', absPath: '/repo/my file.ts' });
      await openLinkTarget('my%20file.ts:3:7', C);
      expect(api.provider.resolvePath).toHaveBeenLastCalledWith('my file.ts', { base: '/repo' }, PID);
      await openLinkTarget('file:///repo/my%20file.ts#L3-L9', C);
      expect(api.provider.resolvePath).toHaveBeenLastCalledWith('file:///repo/my%20file.ts', { base: '/repo' }, PID);
    });

    it('reports a missing path (inside or outside the project) as missing, opening nothing', async () => {
      const onOutcome = vi.fn();
      resolveTo({ exists: false, insideProject: false, relPath: null, absPath: '/srv/example/nothing' });
      await openLinkTarget('/srv/example/nothing', { ...C, onOutcome });
      expect(onOutcome).toHaveBeenCalledWith({ kind: 'missing', target: '/srv/example/nothing' });
      resolveTo({ exists: false, insideProject: true, relPath: 'gone.ts', absPath: '/repo/gone.ts' });
      expect(await openLinkTarget('gone.ts', C)).toEqual({ kind: 'missing', target: 'gone.ts' });
      expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
    });

    it('opens an existing file outside the project, worktrees and session as an external file by its absolute path, with no Explorer reveal', async () => {
      resolveTo({ insideProject: false, relPath: null, absPath: '/srv/example/other/./notes.md' });
      const outcome = await openLinkTarget('/srv/example/other/notes.md:12', C);
      expect(outcome.kind).toBe('opened');
      expect(api.provider.resolvePath).toHaveBeenLastCalledWith('/srv/example/other/notes.md', { base: '/repo' }, PID);
      expect(useContentSelection.getState().selectionFor(PID)).toEqual({
        path: '/srv/example/other/notes.md',
        worktreePath: '',
        kind: 'external-file',
      });
      expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
    });

    it('a directory outside the project is revealed-dir with no selection and no Explorer reveal', async () => {
      resolveTo({ isDir: true, insideProject: false, relPath: null, absPath: '/srv/example/other' });
      expect(await openLinkTarget('/srv/example/other', C)).toEqual({ kind: 'revealed-dir' });
      expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
      expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
    });

    it('opens an in-project file as a file selection and reveals it; a directory is revealed', async () => {
      resolveTo({ insideProject: true, relPath: 'src/a.ts', absPath: '/repo/src/a.ts' });
      expect((await openLinkTarget('src/a.ts', C)).kind).toBe('opened');
      expect(useContentSelection.getState().selectionFor(PID)).toEqual({ path: 'src/a.ts', worktreePath: '', kind: 'file' });
      expect(useExplorerStore.getState().revealTarget[KP]).toBe('src/a.ts');
      resolveTo({ isDir: true, insideProject: true, relPath: 'src', absPath: '/repo/src' });
      expect(await openLinkTarget('src', C)).toEqual({ kind: 'revealed-dir' });
      expect(useExplorerStore.getState().revealTarget[KP]).toBe('src');
    });

    it('opens a file in a listed worktree outside the root relative to that worktree, with no Explorer reveal', async () => {
      const { useWorktreeStore } = await import('../worktree/worktreeStore');
      const rec = (path: string) => ({ path, branch: 'b', head: 'h', locked: false, prunable: false, detached: false });
      useWorktreeStore.setState({
        byLocation: { [KP]: { worktrees: [rec('/repo'), rec('/srv/example/wt')], activeWorktree: '/repo', loading: false } },
      });
      resolveTo({ insideProject: false, relPath: null, absPath: '/srv/example/wt/src/b.ts' });
      await openLinkTarget('/srv/example/wt/src/b.ts', C);
      expect(useContentSelection.getState().selectionFor(PID)).toEqual({
        path: 'src/b.ts',
        worktreePath: '/srv/example/wt',
        kind: 'file',
      });
      expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
    });

    it('is unavailable when the provider throws or there is no project', async () => {
      api.provider.resolvePath.mockRejectedValue(new Error('gone'));
      expect(await openLinkTarget('/srv/example/a.md', C)).toEqual({ kind: 'unavailable' });
      expect(await openLinkTarget('/srv/example/a.md', { ...C, projectId: null })).toEqual({ kind: 'unavailable' });
      expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
    });
  });
});

describe('linkPathFor (Copy path of a link)', () => {
  beforeEach(() => vi.mocked(window.open).mockClear());

  it('copies the absolute path a click resolves, with the same resolvePath call, and opens nothing', async () => {
    resolveTo({ insideProject: true, relPath: 'docs/a.md', absPath: '/repo/docs/a.md' });
    const onOutcome = vi.fn();
    const ctx = { projectId: PID, base: 'docs', onOutcome };
    expect(await linkPathFor('a.md', ctx)).toEqual({ kind: 'path', path: '/repo/docs/a.md', exists: true, isDir: false });
    await openLinkTarget('a.md', { projectId: PID, base: 'docs' });
    // The copy and the click ask the provider the same question.
    expect(api.provider.resolvePath.mock.calls[0]).toEqual(api.provider.resolvePath.mock.calls[1]);
    expect(api.provider.resolvePath.mock.calls[0]).toEqual(['a.md', { base: 'docs' }, PID]);
    expect(onOutcome).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('never selects or reveals anything', async () => {
    resolveTo({ insideProject: true, relPath: 'src/a.ts', absPath: '/repo/src/a.ts' });
    await linkPathFor('src/a.ts', { projectId: PID });
    expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
    expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
  });

  it("is the remote host's path for a remote project (the provider resolves on that host)", async () => {
    resolveTo({ insideProject: true, relPath: 'src/a.ts', absPath: '/srv/remote-repo/src/a.ts' });
    expect(await linkPathFor('src/a.ts', { projectId: PID })).toMatchObject({
      kind: 'path',
      path: '/srv/remote-repo/src/a.ts',
    });
  });

  it('cleans an untrusted link as the click does: suffix dropped, percent-decoded, path normalized', async () => {
    resolveTo({ absPath: '/wt/feature//src/./my file.ts' });
    const got = await linkPathFor('src/my%20file.ts#L12', { projectId: PID, base: '/wt/feature', confine: true });
    expect(api.provider.resolvePath).toHaveBeenCalledWith('src/my file.ts', { base: '/wt/feature' }, PID);
    expect(got).toMatchObject({ kind: 'path', path: '/wt/feature/src/my file.ts' });
  });

  it('a path that does not exist still has a path (the click would do nothing; the copy copies it)', async () => {
    resolveTo({ exists: false, absPath: '/repo/ghost.txt' });
    expect(await linkPathFor('ghost.txt', { projectId: PID })).toMatchObject({ kind: 'path', path: '/repo/ghost.txt', exists: false });
  });

  it('a web link is its address, with nothing resolved or opened', async () => {
    expect(await linkPathFor(' https://example.com/x ', { projectId: PID })).toEqual({ kind: 'web', url: 'https://example.com/x' });
    expect(api.provider.resolvePath).not.toHaveBeenCalled();
    expect(window.open).not.toHaveBeenCalled();
  });

  it('a refused scheme, no project or a provider that cannot answer has no path', async () => {
    expect(await linkPathFor('vscode://x', { projectId: PID, confine: true })).toMatchObject({
      kind: 'none',
      outcome: { kind: 'refused' },
    });
    expect(await linkPathFor('a.ts', { projectId: null })).toMatchObject({ kind: 'none', outcome: { kind: 'unavailable' } });
    api.provider.resolvePath.mockRejectedValue(new Error('session gone'));
    expect(await linkPathFor('a.ts', { projectId: PID })).toMatchObject({ kind: 'none', outcome: { kind: 'unavailable' } });
  });
});

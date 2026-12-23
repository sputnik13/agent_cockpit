// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ResolvedPath } from '@shared/providers/types';

// `agentCockpit` captures `window.api` at import time, so install the fake
// bridge before the modules under test import it.
const api = vi.hoisted(() => {
  const provider = { resolvePath: vi.fn() };
  const homeDir = vi.fn();
  (globalThis as unknown as { window: { api: unknown } }).window.api = { provider, homeDir };
  return { provider, homeDir };
});

import { openLinkTarget } from './openLinkTarget';
import { useContentSelection } from '../content';
import { useExplorerStore } from '../explorer/explorerStore';
import { useProjectsStore } from '../providerClient/projectsStore';
import { keyAt, localProject, seedProjects } from '../testing/locationFixtures';

const PID = 'p1';
/** The project's home location key (step 4, P4.3): a revealed path expands the home's Explorer tree. */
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
  api.homeDir.mockReset();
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

    it('refuses an outside path whether or not it exists, and reports the outcome', async () => {
      const onOutcome = vi.fn();
      resolveTo({ exists: false, insideProject: false, relPath: null, absPath: '/etc/nothing' });
      await openLinkTarget('/etc/nothing', { ...C, onOutcome });
      expect(onOutcome).toHaveBeenCalledWith({ kind: 'refused', target: '/etc/nothing', reason: 'outside-project' });
      expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
    });

    it('does not open an out-of-project file as external, unlike a trusted link', async () => {
      resolveTo({ insideProject: false, relPath: null, absPath: '/etc/hosts' });
      expect((await openLinkTarget('/etc/hosts', C)).kind).toBe('refused');
      expect(useContentSelection.getState().selectionFor(PID)).toBeNull();
    });
  });

  describe("confine with the agent session's own directory", () => {
    const ROOT = '/home/u/work/repo';
    const setProject = (connection: unknown): void =>
      useProjectsStore.setState({ projects: [{ id: PID, label: 'p', kind: 'local', connection }] as never, activeId: PID });
    const local = (): void => setProject({ kind: 'local', rootPath: ROOT });
    const remote = (): void => setProject({ kind: 'remote', host: 'h', user: 'u', remotePath: ROOT });
    const S = (sessionDir: string) => ({ projectId: PID, base: sessionDir, sessionDir, confine: true }) as const;
    const outside = (absPath: string, over: Partial<ResolvedPath> = {}): void =>
      resolveTo({ insideProject: false, relPath: null, absPath, ...over });
    const selection = () => useContentSelection.getState().selectionFor(PID);

    beforeEach(() => {
      local();
      api.homeDir.mockResolvedValue('/home/u');
    });

    it('opens a file inside the session directory as an external file, by its normalized absolute path', async () => {
      outside('/home/u/notes/./plan.md');
      const outcome = await openLinkTarget('plan.md', S('/home/u/notes'));
      expect(api.provider.resolvePath).toHaveBeenCalledWith('plan.md', { base: '/home/u/notes' }, PID);
      expect(outcome).toMatchObject({ kind: 'opened' });
      expect(selection()).toEqual({ path: '/home/u/notes/plan.md', worktreePath: '', kind: 'external-file' });
      expect(useExplorerStore.getState().revealTarget[KP] ?? null).toBeNull();
    });

    it('reports a missing file and a directory inside it without opening anything', async () => {
      outside('/home/u/notes/gone.md', { exists: false });
      expect(await openLinkTarget('gone.md', S('/home/u/notes'))).toEqual({ kind: 'missing', target: 'gone.md' });
      outside('/home/u/notes/sub', { isDir: true });
      expect((await openLinkTarget('sub', S('/home/u/notes'))).kind).toBe('revealed-dir');
      expect(selection()).toBeNull();
    });

    it('still refuses a path outside the session directory and the project, directly or by climbing out', async () => {
      outside('/home/u/.ssh/id_rsa');
      expect(await openLinkTarget('/home/u/.ssh/id_rsa', S('/home/u/notes'))).toEqual({
        kind: 'refused',
        target: '/home/u/.ssh/id_rsa',
        reason: 'outside-project',
      });
      outside('/home/u/notes/../.ssh/id_rsa');
      expect((await openLinkTarget('../.ssh/id_rsa', S('/home/u/notes'))).kind).toBe('refused');
      // A sibling whose name starts with the session directory's is not inside it.
      outside('/home/u/notes-old/a.md');
      expect((await openLinkTarget('/home/u/notes-old/a.md', S('/home/u/notes'))).kind).toBe('refused');
      expect(selection()).toBeNull();
    });

    it("never adopts `/`, the user's home or an ancestor of the project root as the session directory", async () => {
      for (const [dir, abs] of [
        ['/', '/etc/hosts'],
        ['/home/u', '/home/u/.ssh/id_rsa'],
        ['/home/u/', '/home/u/.ssh/id_rsa'],
        ['/home/u/work', '/home/u/work/other/secret.txt'],
        ['/home/u/work/repo/..', '/home/u/work/other/secret.txt'],
      ] as const) {
        outside(abs);
        expect((await openLinkTarget(abs, S(dir))).kind, dir).toBe('refused');
      }
      expect(selection()).toBeNull();
    });

    it("refuses the user's home as the session directory even when the project lives outside it", async () => {
      setProject({ kind: 'local', rootPath: '/srv/repo' });
      outside('/home/u/.ssh/id_rsa');
      expect((await openLinkTarget('.ssh/id_rsa', S('/home/u'))).kind).toBe('refused');
      outside('/home/u/notes/plan.md');
      expect((await openLinkTarget('plan.md', S('/home/u/notes'))).kind).toBe('opened');
    });

    it('keeps the project root and worktrees first: a file in the project opens as a project file', async () => {
      resolveTo({ insideProject: true, relPath: 'src/a.ts', absPath: `${ROOT}/src/a.ts` });
      await openLinkTarget(`${ROOT}/src/a.ts`, S('/home/u/notes'));
      expect(selection()).toEqual({ path: 'src/a.ts', worktreePath: '', kind: 'file' });
      expect(api.homeDir).not.toHaveBeenCalled();
    });

    it('fails closed when the home directory cannot be read, or the project is unknown', async () => {
      api.homeDir.mockRejectedValue(new Error('no ipc'));
      outside('/home/u/notes/plan.md');
      expect((await openLinkTarget('plan.md', S('/home/u/notes'))).kind).toBe('refused');
      api.homeDir.mockResolvedValue('');
      expect((await openLinkTarget('plan.md', S('/home/u/notes'))).kind).toBe('refused');
      api.homeDir.mockResolvedValue('/home/u');
      useProjectsStore.setState({ projects: [], activeId: null });
      expect((await openLinkTarget('plan.md', S('/home/u/notes'))).kind).toBe('refused');
      expect(selection()).toBeNull();
    });

    it('works the same on a remote project, with the floor it can check there (no home of the remote host)', async () => {
      remote();
      outside('/srv/notes/plan.md');
      expect((await openLinkTarget('plan.md', S('/srv/notes'))).kind).toBe('opened');
      expect(selection()).toEqual({ path: '/srv/notes/plan.md', worktreePath: '', kind: 'external-file' });
      expect(api.homeDir).not.toHaveBeenCalled();
      for (const dir of ['/', '/home/u/work']) {
        outside('/home/u/work/other/secret.txt');
        expect((await openLinkTarget('/home/u/work/other/secret.txt', S(dir))).kind, dir).toBe('refused');
      }
    });

    it('without a session directory, a path outside the project is refused as before', async () => {
      outside('/home/u/notes/plan.md');
      expect((await openLinkTarget('/home/u/notes/plan.md', { projectId: PID, confine: true })).kind).toBe('refused');
      expect(api.homeDir).not.toHaveBeenCalled();
    });
  });
});

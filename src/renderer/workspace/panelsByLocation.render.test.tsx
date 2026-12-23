// @vitest-environment jsdom
/**
 * Render-level A -> B -> A (step 4, P4.3): through project switches, every COMMITTED render of the Changes, Workgraph
 * and Explorer panels shows only the data of the location the active project (as the navigation value has it) shows. A probe subscribed to the
 * same navigation value re-renders in the same commit as the panel; its layout effect reads the DOM of that commit
 * before paint.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import type { BeadsTaskGraph, Changeset, WorktreeRecord } from '@shared/ipc/channels';

const wt = (path: string): WorktreeRecord => ({ path, branch: 'main', head: 'abc', locked: false, prunable: false, detached: false });
const changeset = (worktree: string, file: string): Changeset => ({
  worktree,
  baseline: 'HEAD',
  baselineKind: 'HEAD',
  files: [{ oldPath: null, newPath: file, status: 'modified', isBinary: false, isGenerated: false, sizeBytes: null, staged: false }],
  generatedAt: '2026-01-01T00:00:00.000Z',
});

const graph = (title: string): BeadsTaskGraph => ({
  source: { kind: 'jsonl', path: '.beads/issues.jsonl' },
  schemaCompatible: true,
  issues: [
    { id: `${title}-1`, title, body: '', status: 'open', priority: 2, issueType: 'task', labels: [], externalRef: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
  ],
  deps: [],
});
const dirEntry = (name: string) => ({ name, path: name, isDir: false });

function installApi(): void {
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    provider: {
      listWorktrees: vi.fn(async (projectId: string) => [wt(projectId === 'A' ? '/a' : '/b')]),
      getChangeset: vi.fn(async (worktreePath: string) =>
        changeset(worktreePath, worktreePath === '/a' ? 'only-in-a.ts' : 'only-in-b.ts'),
      ),
      resolveBranchPoint: vi.fn(async () => null),
      detectBeads: vi.fn(async () => true),
      getTaskGraph: vi.fn(async (projectId: string) => graph(projectId === 'A' ? 'issue-only-in-a' : 'issue-only-in-b')),
      listDir: vi.fn(async (_dir: string, worktreePath?: string) => [dirEntry(worktreePath === '/a' ? 'file-only-in-a.md' : 'file-only-in-b.md')]),
    },
    events: { onWatch: vi.fn(() => () => {}) },
    files: { saveAs: vi.fn() },
    logs: { append: vi.fn().mockResolvedValue(undefined) },
  };
}

afterEach(() => cleanup());

describe('A -> B -> A never commits one project\'s location data under the other', () => {
  it('Changes', async () => {
    installApi();
    vi.resetModules();
    const { ChangesPanel } = await import('@renderer/changes/ChangesPanel');
    const { useChangesStore } = await import('@renderer/changes/changesStore');
    const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');
    const { useProjectsStore } = await import('@renderer/providerClient/projectsStore');
    const { useSessionStore } = await import('@renderer/providerClient/sessionStore');
    const { useNavigationStore } = await import('./navigationStore');
    const { keyAt, localProject, seedProjects } = await import('@renderer/testing/locationFixtures');
    seedProjects([localProject('A', '/a'), localProject('B', '/b')], 'A');
    useSessionStore.setState({
      statuses: { A: { state: 'connected', since: 'x' }, B: { state: 'connected', since: 'x' } } as never,
    });
    for (const k of [keyAt('/a'), keyAt('/b')]) {
      await useWorktreeStore.getState().loadWorktrees(k);
      await useChangesStore.getState().refresh(k);
    }

    const commits: Array<{ active: string | null; text: string }> = [];
    function Probe({ root }: { root: () => HTMLElement | null }): null {
      const active = useNavigationStore((s) => s.activeProjectId);
      useLayoutEffect(() => {
        commits.push({ active, text: root()?.textContent ?? '' });
      });
      return null;
    }
    let host: HTMLElement | null = null;
    render(
      <>
        <div ref={(el) => (host = el)}>
          <ChangesPanel />
        </div>
        <Probe root={() => host} />
      </>,
    );
    for (const id of ['B', 'A', 'B', 'A']) {
      act(() => useProjectsStore.setState({ activeId: id }));
    }
    const switched = commits.filter((c) => c.active !== null);
    expect(switched.length).toBeGreaterThanOrEqual(5);
    for (const c of switched) {
      const own = c.active === 'A' ? 'only-in-a.ts' : 'only-in-b.ts';
      const other = c.active === 'A' ? 'only-in-b.ts' : 'only-in-a.ts';
      expect(c.text, `active ${c.active}`).not.toContain(other);
      expect(c.text, `active ${c.active}`).toContain(own);
    }
  });

  async function switchesNeverMix(
    mount: () => Promise<JSX.Element>,
    own: { A: string; B: string },
    preload: (k: string) => Promise<void>,
  ): Promise<void> {
    installApi();
    vi.resetModules();
    const { useProjectsStore } = await import('@renderer/providerClient/projectsStore');
    const { useSessionStore } = await import('@renderer/providerClient/sessionStore');
    const { useNavigationStore } = await import('./navigationStore');
    const { keyAt, localProject, seedProjects } = await import('@renderer/testing/locationFixtures');
    seedProjects([localProject('A', '/a'), localProject('B', '/b')], 'A');
    useSessionStore.setState({
      statuses: { A: { state: 'connected', since: 'x' }, B: { state: 'connected', since: 'x' } } as never,
    });
    for (const k of [keyAt('/a'), keyAt('/b')]) await preload(k);
    const panel = await mount();
    const commits: Array<{ active: string | null; text: string }> = [];
    function Probe({ root }: { root: () => HTMLElement | null }): null {
      const active = useNavigationStore((s) => s.activeProjectId);
      useLayoutEffect(() => {
        commits.push({ active, text: root()?.textContent ?? '' });
      });
      return null;
    }
    let host: HTMLElement | null = null;
    render(
      <>
        <div ref={(el) => (host = el)}>{panel}</div>
        <Probe root={() => host} />
      </>,
    );
    // Each project's data shown once (a panel that reads on mount has it from then on).
    expect(await screen.findByText(own.A, { exact: false })).toBeTruthy();
    act(() => useProjectsStore.setState({ activeId: 'B' }));
    expect(await screen.findByText(own.B, { exact: false })).toBeTruthy();
    act(() => useProjectsStore.setState({ activeId: 'A' }));
    expect(await screen.findByText(own.A, { exact: false })).toBeTruthy();
    for (const id of ['B', 'A', 'B', 'A']) {
      act(() => useProjectsStore.setState({ activeId: id }));
    }
    const switched = commits.filter((c) => c.active !== null);
    expect(switched.length).toBeGreaterThanOrEqual(5);
    for (const c of switched) {
      const other = c.active === 'A' ? own.B : own.A;
      expect(c.text, `active ${c.active}`).not.toContain(other);
    }
  }

  it('Workgraph', async () => {
    await switchesNeverMix(
      async () => {
        const { BeadsPanel } = await import('@renderer/beads/BeadsPanel');
        return <BeadsPanel />;
      },
      { A: 'issue-only-in-a', B: 'issue-only-in-b' },
      async (k) => {
        const { useBeadsStore } = await import('@renderer/beads/beadsStore');
        await useBeadsStore.getState().load(k);
      },
    );
  });

  it('Explorer', async () => {
    await switchesNeverMix(
      async () => {
        const { ExplorerPanel } = await import('@renderer/explorer/ExplorerPanel');
        return <ExplorerPanel />;
      },
      { A: 'file-only-in-a.md', B: 'file-only-in-b.md' },
      async (k) => {
        const { useWorktreeStore } = await import('@renderer/worktree/worktreeStore');
        await useWorktreeStore.getState().loadWorktrees(k);
      },
    );
  });
});

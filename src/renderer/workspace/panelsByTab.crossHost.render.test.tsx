// @vitest-environment jsdom
/**
 * Render-level tab A -> tab B -> tab A within ONE project whose tab A runs on the project folder's host and tab B on
 * another host (proposal T-CH6): through the real navigation value, the real `panelDataSync` and the real panel
 * stores, every COMMITTED render of Changes, Explorer and Workgraph shows only the data of the location the active
 * tab is at. Tab A's location is read through the project, tab B's by `{hostId, root}` (never through the project),
 * and held in main only while the project's presence on that host is connected. A probe subscribed to the same
 * navigation value re-renders in the same commit as the panel; its layout effect reads the DOM of that commit before
 * paint. A mutation observer on the panel records every later change of its DOM (a read that settles after the
 * switch) with the location the navigation value has then.
 *
 * And with the other host down: the panel shows that host's block with its Reconnect, never tab A's data and never
 * what it last read for tab B, while tab A's own data is untouched; the project folder's host going down does not
 * take tab B's data away.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import type { BeadsTaskGraph, Changeset, WorktreeRecord } from '@shared/ipc/channels';
import type { Location } from '@shared/hostProject/keys';

const FAR: Location = { hostId: 'host-b', root: '/far' };
const THERE = 'P\u0000host-b';
const TAB_A = 'term:mux:e1:w1';
const TAB_B = 'term:host:host-b:r1';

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

interface FakeApi {
  provider: Record<string, ReturnType<typeof vi.fn>>;
  location: Record<string, ReturnType<typeof vi.fn>>;
  watch: Record<string, ReturnType<typeof vi.fn>>;
  windows: Record<string, ReturnType<typeof vi.fn>>;
}

/** Tab A's location answers only through the project; tab B's only by its location. Anything else is a failure. */
function installApi(): FakeApi {
  const far = (l: Location): void => {
    if (l.hostId !== FAR.hostId || l.root !== FAR.root) throw new Error(`a read of an unexpected location ${l.hostId}:${l.root}`);
  };
  const own = (projectId: string): void => {
    if (projectId !== 'P') throw new Error(`a read through an unexpected project ${projectId}`);
  };
  const api = {
    provider: {
      listWorktrees: vi.fn(async (projectId: string) => (own(projectId), [wt('/a')])),
      getChangeset: vi.fn(async (worktreePath: string, _b: unknown, projectId: string) => (own(projectId), changeset(worktreePath, 'only-at-a.ts'))),
      resolveBranchPoint: vi.fn(async () => null),
      detectBeads: vi.fn(async (projectId: string) => (own(projectId), true)),
      getTaskGraph: vi.fn(async (projectId: string) => (own(projectId), graph('issue-only-at-a'))),
      listDir: vi.fn(async (_dir: string, _wt: unknown, projectId: string) => (own(projectId), [dirEntry('file-only-at-a.md')])),
    },
    location: {
      listWorktrees: vi.fn(async (l: Location) => (far(l), [wt('/far')])),
      getChangeset: vi.fn(async (l: Location, worktreePath: string) => (far(l), changeset(worktreePath, 'only-at-b.ts'))),
      resolveBranchPoint: vi.fn(async () => null),
      detectBeads: vi.fn(async (l: Location) => (far(l), true)),
      getTaskGraph: vi.fn(async (l: Location) => (far(l), graph('issue-only-at-b'))),
      listDir: vi.fn(async (l: Location) => (far(l), [dirEntry('file-only-at-b.md')])),
    },
    watch: {
      holdPanelLocation: vi.fn(async () => undefined),
      setActiveWorktree: vi.fn(async () => undefined),
      setActiveWorktreeAt: vi.fn(async () => undefined),
    },
    agent: { list: vi.fn(async () => []), statusWatch: vi.fn(async () => []), reconcilePanes: vi.fn(async () => null) },
    windows: {
      list: vi.fn(async () => []),
      onChanged: vi.fn(() => () => {}),
      create: vi.fn(async () => ({ ok: true, scopeId: THERE })),
    },
    events: { onWatch: vi.fn(() => () => {}) },
    files: { saveAs: vi.fn() },
    logs: { append: vi.fn().mockResolvedValue(undefined) },
  };
  (globalThis as unknown as { window: { api: unknown } }).window.api = api;
  return api as unknown as FakeApi;
}

type PanelName = 'Changes' | 'Explorer' | 'Workgraph';
const OWN: Record<PanelName, { A: string; B: string }> = {
  Changes: { A: 'only-at-a.ts', B: 'only-at-b.ts' },
  Explorer: { A: 'file-only-at-a.md', B: 'file-only-at-b.md' },
  Workgraph: { A: 'issue-only-at-a', B: 'issue-only-at-b' },
};

async function panelOf(name: PanelName): Promise<JSX.Element> {
  if (name === 'Changes') {
    const { ChangesPanel } = await import('@renderer/changes/ChangesPanel');
    return <ChangesPanel />;
  }
  if (name === 'Explorer') {
    const { ExplorerPanel } = await import('@renderer/explorer/ExplorerPanel');
    return <ExplorerPanel />;
  }
  const { BeadsPanel } = await import('@renderer/beads/BeadsPanel');
  return <BeadsPanel />;
}

/**
 * One project `P` at this computer's `/a`, following the active tab: tab A a terminal on this computer started in
 * the project folder, tab B a recorded terminal window on host-b whose location main resolved to `/far`. Both
 * presences connected; the real orchestrator running.
 */
async function setUp(name: PanelName) {
  const api = installApi();
  vi.resetModules();
  const { useSessionStore } = await import('@renderer/providerClient/sessionStore');
  const { useNavigationStore, selectActiveScope } = await import('./navigationStore');
  const { useWorkspaceTabsStore } = await import('./workspaceTabsStore');
  const { useMuxTopologyStore } = await import('@renderer/terminal/muxTopologyStore');
  const { useTerminalFoldersStore } = await import('@renderer/windows/terminalFoldersStore');
  const { useTerminalWindowsStore } = await import('@renderer/windows/terminalWindowsStore');
  const { useHostsStore } = await import('@renderer/hosts/hostsStore');
  const { initPanelDataSync } = await import('./panelDataSync');
  const { keyAt, localProject, muxSnapshot, seedProjects, terminalOn } = await import('@renderer/testing/locationFixtures');

  seedProjects([localProject('P', '/a', { mode: 'follow' })], 'P');
  useHostsStore.setState({
    hosts: [
      { hostId: 'local', kind: 'local', name: 'this computer', projectIds: ['P'] },
      { hostId: 'host-b', kind: 'remote', name: 'host-b', projectIds: [] },
    ] as never,
  });
  useMuxTopologyStore.setState({ byProject: { P: { snapshot: muxSnapshot([['w1', 'k1']]), loaded: true } } });
  useTerminalFoldersStore.getState().set('P', { k1: '/a' });
  useTerminalWindowsStore.getState().set('P', [terminalOn('P', 'host-b', '/far/src', 'r1', FAR)]);
  useWorkspaceTabsStore.setState({ byProject: { P: { order: [TAB_A, TAB_B], active: TAB_A } } });

  const KA = keyAt('/a');
  const KB = keyAt('/far', 'host-b');
  const setStatus = (statuses: Record<string, string>): void =>
    act(() => {
      useSessionStore.setState({
        statuses: Object.fromEntries(Object.entries(statuses).map(([k, state]) => [k, { state, since: 'x' }])) as never,
      });
    });
  const show = (tab: string): void => act(() => useWorkspaceTabsStore.getState().setActive('P', tab));

  const off = initPanelDataSync();
  setStatus({ P: 'connected', [THERE]: 'connected' });

  const commits: Array<{ key: string | null; text: string }> = [];
  function Probe({ root }: { root: () => HTMLElement | null }): null {
    const key = useNavigationStore((s) => selectActiveScope(s)?.key ?? null);
    useLayoutEffect(() => {
      commits.push({ key, text: root()?.textContent ?? '' });
    });
    return null;
  }
  let host: HTMLElement | null = null;
  const panel = await panelOf(name);
  render(
    <>
      <div ref={(el) => (host = el)}>{panel}</div>
      <Probe root={() => host} />
    </>,
  );
  const text = (): string => host?.textContent ?? '';
  // Every DOM change of the panel after a commit (a read that settled late), with the location shown then.
  const observer = new MutationObserver(() => {
    commits.push({ key: selectActiveScope(useNavigationStore.getState())?.key ?? null, text: text() });
  });
  observer.observe(host!, { childList: true, subtree: true, characterData: true });
  const stop = (): void => {
    observer.disconnect();
    off();
  };
  return { api, off: stop, KA, KB, setStatus, show, commits, text, own: OWN[name] };
}

afterEach(() => cleanup());

describe('tab A (the project folder\'s host) -> tab B (another host) -> tab A shows each location\'s own data (T-CH6)', () => {
  for (const name of ['Changes', 'Explorer', 'Workgraph'] as const) {
    it(name, async () => {
      const t = await setUp(name);
      try {
        expect(await screen.findByText(t.own.A, { exact: false })).toBeTruthy();
        expect(t.text()).not.toContain(t.own.B);
        // Nothing of the other host is read or held while no panel shows it.
        expect(t.api.location.listWorktrees).not.toHaveBeenCalled();
        expect(t.api.watch.holdPanelLocation).not.toHaveBeenCalled();

        t.show(TAB_B);
        expect(await screen.findByText(t.own.B, { exact: false })).toBeTruthy();
        expect(t.text()).not.toContain(t.own.A);
        expect(t.api.watch.holdPanelLocation).toHaveBeenLastCalledWith('P', FAR);

        t.show(TAB_A);
        expect(await screen.findByText(t.own.A, { exact: false })).toBeTruthy();
        expect(t.text()).not.toContain(t.own.B);
        expect(t.api.watch.holdPanelLocation).toHaveBeenLastCalledWith('P', null);

        // Both locations hold data now: fast switches commit each tab with its own location's data only.
        for (const tab of [TAB_B, TAB_A, TAB_B, TAB_A]) t.show(tab);
        await waitFor(() => expect(t.text()).toContain(t.own.A));

        const atA = t.commits.filter((c) => c.key === t.KA);
        const atB = t.commits.filter((c) => c.key === t.KB);
        expect(atA.length).toBeGreaterThanOrEqual(3);
        expect(atB.length).toBeGreaterThanOrEqual(3);
        expect(t.commits.every((c) => c.key === t.KA || c.key === t.KB)).toBe(true);
        for (const c of atA) expect(c.text, 'a commit at tab A').not.toContain(t.own.B);
        for (const c of atB) expect(c.text, 'a commit at tab B').not.toContain(t.own.A);
        // Both were shown with data in a committed render (not only an empty or loading panel).
        expect(atA.some((c) => c.text.includes(t.own.A))).toBe(true);
        expect(atB.some((c) => c.text.includes(t.own.B))).toBe(true);

        // Addressing: tab B's location was read by its host and root, tab A's through the project (the fake throws
        // on anything else, and a thrown read would have left its panel without its data).
        expect(t.api.location.listWorktrees).toHaveBeenCalledWith(FAR);
        expect(t.api.provider.listWorktrees).toHaveBeenCalledWith('P');
        // The hold names only tab B's location, or none.
        for (const [projectId, location] of t.api.watch.holdPanelLocation.mock.calls) {
          expect(projectId).toBe('P');
          expect(location === null || (location as Location).hostId === 'host-b').toBe(true);
        }
      } finally {
        t.off();
      }
    });
  }
});

describe('with the other host down, its tab shows that host\'s block and no location\'s data', () => {
  for (const name of ['Changes', 'Explorer', 'Workgraph'] as const) {
    it(name, async () => {
      const t = await setUp(name);
      try {
        t.show(TAB_B);
        expect(await screen.findByText(t.own.B, { exact: false })).toBeTruthy();

        // The project folder's host goes down: tab B's data stays (it is reached through the other presence).
        t.setStatus({ P: 'disconnected', [THERE]: 'connected' });
        expect(t.text()).toContain(t.own.B);
        expect(screen.queryByText(/is disconnected|is not connected/)).toBeNull();
        // And tab A then shows the project's own offline block, not tab B's data.
        t.show(TAB_A);
        expect(screen.getByText('P is disconnected')).toBeTruthy();
        expect(t.text()).not.toContain(t.own.A);
        expect(t.text()).not.toContain(t.own.B);
        t.setStatus({ P: 'connected', [THERE]: 'connected' });
        expect(await screen.findByText(t.own.A, { exact: false })).toBeTruthy();

        // The other host goes down while its tab is shown.
        t.show(TAB_B);
        expect(await screen.findByText(t.own.B, { exact: false })).toBeTruthy();
        const holds = t.api.watch.holdPanelLocation.mock.calls.length;
        t.setStatus({ P: 'connected', [THERE]: 'disconnected' });
        expect(screen.getByText('host-b is not connected')).toBeTruthy();
        expect(screen.getByText(/The panels show \/far on host-b\./)).toBeTruthy();
        expect(t.text()).not.toContain(t.own.A);
        expect(t.text()).not.toContain(t.own.B);
        // Main released the hold on that presence's own edge: the renderer sends nothing.
        expect(t.api.watch.holdPanelLocation.mock.calls.length).toBe(holds);
        // Tab A is untouched by it.
        t.show(TAB_A);
        expect(await screen.findByText(t.own.A, { exact: false })).toBeTruthy();
        expect(screen.queryByText('host-b is not connected')).toBeNull();

        // Reconnect connects THAT presence (the one Reconnect: `windows:create` with `connectOnly`).
        t.show(TAB_B);
        fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
        expect(t.api.windows.create).toHaveBeenCalledWith({ projectId: 'P', hostId: 'host-b', kind: 'terminal', directory: '/far', connectOnly: true });
        const reads = t.api.location.listWorktrees.mock.calls.length;
        t.setStatus({ P: 'connected', [THERE]: 'connected' });
        expect(await screen.findByText(t.own.B, { exact: false })).toBeTruthy();
        // Read again on its connect edge, and held again.
        expect(t.api.location.listWorktrees.mock.calls.length).toBeGreaterThan(reads);
        expect(t.api.watch.holdPanelLocation).toHaveBeenLastCalledWith('P', FAR);
      } finally {
        t.off();
      }
    });
  }
});

describe('with the other host on its way, its tab says it is connecting: no data, no empty list, no error', () => {
  for (const name of ['Changes', 'Explorer', 'Workgraph'] as const) {
    it(name, async () => {
      const t = await setUp(name);
      try {
        t.show(TAB_B);
        expect(await screen.findByText(t.own.B, { exact: false })).toBeTruthy();
        for (const state of ['connecting', 'reconnecting'] as const) {
          t.setStatus({ P: 'connected', [THERE]: state });
          expect(screen.getByText('Connecting to host-b…'), state).toBeTruthy();
          expect(screen.getByText('The panels show /far on host-b.'), state).toBeTruthy();
          expect(t.text(), state).not.toContain(t.own.B);
          expect(t.text(), state).not.toContain(t.own.A);
          expect(screen.queryByText(/No changes|No beads|not connected|Could not/), state).toBeNull();
          // Tab A is the project's own presence: untouched.
          t.show(TAB_A);
          expect(await screen.findByText(t.own.A, { exact: false })).toBeTruthy();
          expect(screen.queryByText('Connecting to host-b…')).toBeNull();
          t.show(TAB_B);
          t.setStatus({ P: 'connected', [THERE]: 'connected' });
          expect(await screen.findByText(t.own.B, { exact: false })).toBeTruthy();
          expect(screen.queryByText('Connecting to host-b…')).toBeNull();
        }
        // The project's OWN presence on its way shows no such block (its panels behave as they always did).
        t.show(TAB_A);
        t.setStatus({ P: 'connecting', [THERE]: 'connected' });
        expect(screen.queryByText(/Connecting to /)).toBeNull();
      } finally {
        t.off();
      }
    });
  }
});

// @vitest-environment jsdom
/**
 * The navigation value (step 4, P4.3): the active project and the location each project's panels show change in ONE
 * set, derived from the projects (home, panel setting), the active strip tab and the agent windows' locations.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { useSessionStore } from '@renderer/providerClient/sessionStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { keyAt, localProject, seedProjects } from '@renderer/testing/locationFixtures';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import {
  memoryProjectOf,
  readTargetOf,
  recomputeNavigation,
  selectActiveScope,
  shownKeyOf,
  useNavigationStore,
} from './navigationStore';

const AGENT_DIR = { hostId: 'local', root: '/agent-dir' };

beforeEach(() => {
  // This setup has no usable localStorage: a Map-backed fake (as workspaceTabsStore.test.ts does).
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
  useWorkspaceTabsStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  useSessionStore.setState({ statuses: {} });
  seedProjects([], null);
});

function showAgent(projectId: string, agentId: string, location = AGENT_DIR): void {
  useAgentWindowsStore.getState().set(projectId, new Set([agentId]), { [agentId]: location });
  useWorkspaceTabsStore.getState().setActive(projectId, `agent:${agentId}`);
}

describe('the location a project\'s panels show', () => {
  it('pinned to the home: the home, whatever window is active', () => {
    seedProjects([localProject('A', '/a', { mode: 'pinned-home' })]);
    showAgent('A', 'x');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
  });

  it('no setting from main reads as pinned to the home', () => {
    seedProjects([localProject('A', '/a')]);
    showAgent('A', 'x');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
  });

  it('following: the active agent window\'s location on the home\'s host; a terminal tab or another host is the home', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    showAgent('A', 'x');
    expect(shownKeyOf('A')).toBe(keyAt('/agent-dir'));
    useWorkspaceTabsStore.getState().setActive('A', 'term:control:1:@1');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    showAgent('A', 'y', { hostId: 'h-other', root: '/agent-dir' });
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
  });

  it('pinned to a location: that location', () => {
    seedProjects([localProject('A', '/a', { mode: 'pinned', hostId: 'local', root: '/pinned' })]);
    expect(shownKeyOf('A')).toBe(keyAt('/pinned'));
  });
});

describe('one value, one set', () => {
  it('A -> B -> A: every committed value pairs the active project with its OWN location', () => {
    seedProjects(
      [localProject('A', '/a', { mode: 'follow' }), localProject('B', '/b')],
      'A',
    );
    showAgent('A', 'x');
    const expected: Record<string, string> = { A: keyAt('/agent-dir'), B: keyAt('/b') };
    const seen: Array<[string | null, string | null]> = [];
    const off = useNavigationStore.subscribe((s) => {
      const scope = selectActiveScope(s);
      seen.push([s.activeProjectId, scope?.key ?? null]);
    });
    useProjectsStore.setState({ activeId: 'B' });
    useProjectsStore.setState({ activeId: 'A' });
    off();
    expect(seen).toEqual([
      ['B', expected.B],
      ['A', expected.A],
    ]);
  });

  it('an input change that changes nothing sets nothing (no reader re-renders)', () => {
    seedProjects([localProject('A', '/a')]);
    const before = useNavigationStore.getState();
    useProjectsStore.setState({ loaded: true });
    useWorkspaceTabsStore.getState().setActive('A', 'term:control:1:@1');
    expect(useNavigationStore.getState()).toBe(before);
  });
});

describe('reads and UI memory by location', () => {
  it('a home is read through a project at it (a connected one first); another location by its location', () => {
    seedProjects([localProject('A', '/shared'), localProject('B', '/shared'), localProject('C', '/c', { mode: 'follow' })], 'A');
    expect(readTargetOf(keyAt('/shared'))).toEqual({ kind: 'project', projectId: 'A' });
    useSessionStore.setState({ statuses: { B: { state: 'connected', since: 'x' } as never } });
    expect(readTargetOf(keyAt('/shared'))).toEqual({ kind: 'project', projectId: 'B' });
    showAgent('C', 'x');
    expect(readTargetOf(keyAt('/agent-dir'))).toEqual({ kind: 'location', location: AGENT_DIR });
    expect(readTargetOf(keyAt('/nowhere'))).toBeNull();
  });

  it('another project\'s home that no connected project is at is read by location while a connected project shows it', () => {
    // A follows its agent window at B's home; B was never opened (or is disconnected): B has no session to read through.
    seedProjects([localProject('A', '/a', { mode: 'follow' }), localProject('B', '/b')], 'A');
    showAgent('A', 'x', { hostId: 'local', root: '/b' });
    useSessionStore.setState({ statuses: { A: { state: 'connected', since: 'x' } as never } });
    expect(readTargetOf(keyAt('/b'))).toEqual({ kind: 'location', location: { hostId: 'local', root: '/b' } });
    useSessionStore.setState({
      statuses: { A: { state: 'connected', since: 'x' } as never, B: { state: 'disconnected', since: 'x' } as never },
    });
    expect(readTargetOf(keyAt('/b'))).toEqual({ kind: 'location', location: { hostId: 'local', root: '/b' } });
    // Once B is connected its home is read through it again, as before step 4.
    useSessionStore.setState({
      statuses: { A: { state: 'connected', since: 'x' } as never, B: { state: 'connected', since: 'x' } as never },
    });
    expect(readTargetOf(keyAt('/b'))).toEqual({ kind: 'project', projectId: 'B' });
  });

  it('UI memory at a location is the active project\'s when it shows it, else the first project that does', () => {
    seedProjects([localProject('A', '/shared'), localProject('B', '/shared')], 'B');
    expect(memoryProjectOf(keyAt('/shared'))).toBe('B');
    useProjectsStore.setState({ activeId: null });
    expect(memoryProjectOf(keyAt('/shared'))).toBe('A');
    expect(memoryProjectOf(keyAt('/nowhere'))).toBeNull();
  });
});

describe('an unloaded project\'s stored active tab', () => {
  it('is read from storage once, not on every recompute; a loaded project reads the store', () => {
    // B's tabs are stored (an earlier session) but not loaded: its stored active tab is an agent window.
    localStorage.setItem('agent-cockpit:tabs:B', JSON.stringify({ order: ['agent:y'], active: 'agent:y' }));
    useAgentWindowsStore.getState().set('B', new Set(['y']), { y: AGENT_DIR });
    const getItem = vi.spyOn(localStorage, 'getItem');
    seedProjects([localProject('A', '/a'), localProject('B', '/b', { mode: 'follow' })], 'A');
    expect(shownKeyOf('B')).toBe(keyAt('/agent-dir'));
    const reads = (): number => getItem.mock.calls.filter(([k]) => k === 'agent-cockpit:tabs:B').length;
    expect(reads()).toBe(1);
    for (let i = 0; i < 5; i += 1) recomputeNavigation();
    useAgentWindowsStore.getState().set('A', new Set(['x']), { x: AGENT_DIR });
    expect(reads()).toBe(1);
    // Once loaded, the store answers (a tab switch there is seen at once).
    useWorkspaceTabsStore.getState().setActive('B', 'term:tmux:1:@1');
    expect(shownKeyOf('B')).toBe(keyAt('/b'));
  });
});

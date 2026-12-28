// @vitest-environment jsdom
/**
 * The navigation value: the active project and the location each project's panels show change in ONE
 * set, derived from the projects (home, panel setting), the active strip tab and the agent windows' locations.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { useSessionStore } from '@renderer/providerClient/sessionStore';
import { useAgentWindowsStore } from '@renderer/agent/agentWindowsStore';
import { useMuxTopologyStore } from '@renderer/terminal/muxTopologyStore';
import { useTerminalFoldersStore } from '@renderer/windows/terminalFoldersStore';
import { useTerminalWindowsStore } from '@renderer/windows/terminalWindowsStore';
import { keyAt, localProject, muxSnapshot, seedProjects, terminalOn } from '@renderer/testing/locationFixtures';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import {
  memoryProjectOf,
  reachScopeFor,
  reachScopeOf,
  readTargetOf,
  recomputeNavigation,
  scopeOfProject,
  selectActiveScope,
  shownKeyOf,
  shownReachable,
  useNavigationStore,
  windowLocationsFrom,
  windowLocationsOf,
} from './navigationStore';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';

const AGENT_DIR = { hostId: 'local', root: '/agent-dir' };

beforeEach(() => {
  // This setup has no usable localStorage: a Map-backed fake (as workspaceTabsStore.test.ts does).
    installFakeLocalStorage();
  useWorkspaceTabsStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {}, locations: {} });
  useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
  useTerminalFoldersStore.setState({ byProject: {} });
  useMuxTopologyStore.setState({ byProject: {}, loadError: {} });
  useSessionStore.setState({ statuses: {} });
  seedProjects([], null);
});

const FAR = { hostId: 'h-other', root: '/work/far' };
const up = { state: 'connected', since: 'x' } as never;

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

  it('following: the active agent window\'s location, on the project folder\'s host or on another', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    showAgent('A', 'x');
    expect(shownKeyOf('A')).toBe(keyAt('/agent-dir'));
    showAgent('A', 'y', FAR);
    expect(shownKeyOf('A')).toBe(keyAt('/work/far', 'h-other'));
    expect(scopeOfProject('A')!.location).toEqual(FAR);
  });

  it('following: a terminal tab on another host shows its record\'s location (main\'s, else the same rule)', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    // Main names the location (a directory inside a git repository resolves to its root).
    useTerminalWindowsStore.getState().set('A', [terminalOn('A', 'h-other', '/work/far/src', 'r1', FAR)]);
    useWorkspaceTabsStore.getState().setActive('A', 'term:host:h-other:r1');
    expect(scopeOfProject('A')!.location).toEqual(FAR);
    // An older main sends none: the record's host and directory.
    useTerminalWindowsStore.getState().set('A', [terminalOn('A', 'h-other', '/work/else', 'r2')]);
    useWorkspaceTabsStore.getState().setActive('A', 'term:host:h-other:r2');
    expect(scopeOfProject('A')!.location).toEqual({ hostId: 'h-other', root: '/work/else' });
  });

  it('following: a tab that waits for its host (no record) shows the project folder', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    useWorkspaceTabsStore.getState().setActive('A', 'term:host:h-other:not-recorded');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    expect(scopeOfProject('A')!.activeWindow).toBeNull();
  });

  it('following: a terminal tab on the project folder\'s host shows the folder it was started in', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    useMuxTopologyStore.setState({ byProject: { A: { snapshot: muxSnapshot([['w1', 'k1'], ['w2', 'k2'], ['w3', 'k3']]), loaded: true } } });
    useTerminalFoldersStore.getState().set('A', { k1: '/elsewhere/repo', k2: '/a/packages/x' });
    useWorkspaceTabsStore.getState().setActive('A', 'term:mux:e1:w1');
    expect(shownKeyOf('A')).toBe(keyAt('/elsewhere/repo'));
    // A folder inside the project folder is the project folder (one location, the rule main applies).
    useWorkspaceTabsStore.getState().setActive('A', 'term:mux:e1:w2');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    // A terminal whose folder was never kept (started by an older build): the project folder.
    useWorkspaceTabsStore.getState().setActive('A', 'term:mux:e1:w3');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    expect(scopeOfProject('A')!.activeWindow).toBeNull();
    // The window id decides, whatever daemon epoch the saved tab id carries.
    useWorkspaceTabsStore.getState().setActive('A', 'term:mux:older-epoch:w1');
    expect(shownKeyOf('A')).toBe(keyAt('/elsewhere/repo'));
  });

  it('a change of the terminal records, the kept folders or the topology recomputes the value in the same tick', () => {
    seedProjects([localProject('A', '/a', { mode: 'follow' })]);
    useWorkspaceTabsStore.getState().setActive('A', 'term:host:h-other:r1');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    useTerminalWindowsStore.getState().set('A', [terminalOn('A', 'h-other', '/work/far', 'r1')]);
    expect(shownKeyOf('A')).toBe(keyAt('/work/far', 'h-other'));

    useWorkspaceTabsStore.getState().setActive('A', 'term:mux:e1:w1');
    expect(shownKeyOf('A')).toBe(keyAt('/a'));
    useTerminalFoldersStore.getState().set('A', { k1: '/elsewhere/repo' });
    expect(shownKeyOf('A')).toBe(keyAt('/a')); // no window holds that pane yet
    useMuxTopologyStore.setState({ byProject: { A: { snapshot: muxSnapshot([['w1', 'k1']]), loaded: true } } });
    expect(shownKeyOf('A')).toBe(keyAt('/elsewhere/repo'));
  });

  it('pinned to a location on another host: that location, whatever window is active', () => {
    seedProjects([localProject('A', '/a', { mode: 'pinned', ...FAR })]);
    expect(scopeOfProject('A')!.location).toEqual(FAR);
    showAgent('A', 'x');
    expect(scopeOfProject('A')!.location).toEqual(FAR);
  });

  it('pinned to a location: that location', () => {
    seedProjects([localProject('A', '/a', { mode: 'pinned', hostId: 'local', root: '/pinned' })]);
    expect(shownKeyOf('A')).toBe(keyAt('/pinned'));
  });
});

describe('the presence that reaches the shown location', () => {
  it('is the project\'s own on its folder\'s host, and its presence on the location\'s host elsewhere', () => {
    const home = { hostId: 'local', root: '/a' };
    expect(reachScopeFor('A', home, home)).toBe('A');
    expect(reachScopeFor('A', home, { hostId: 'local', root: '/elsewhere' })).toBe('A');
    expect(reachScopeFor('A', home, FAR)).toBe('A\u0000h-other');
    // Nothing shown, or a project main could not key: its own presence, as before.
    expect(reachScopeFor('A', home, null)).toBe('A');
    expect(reachScopeFor('A', null, FAR)).toBe('A');
    expect(reachScopeOf({ projectId: 'A', home, location: FAR })).toBe('A\u0000h-other');
  });

  it('a shown location is reachable only while THAT presence is connected', () => {
    const home = { hostId: 'local', root: '/a' };
    const far = { projectId: 'A', home, location: FAR };
    const near = { projectId: 'A', home, location: home };
    // The project folder's host being up says nothing about the other host, and the reverse.
    expect(shownReachable(far, { A: { state: 'connected' } })).toBe(false);
    expect(shownReachable(far, { 'A\u0000h-other': { state: 'connecting' } })).toBe(false);
    expect(shownReachable(far, { 'A\u0000h-other': { state: 'connected' } })).toBe(true);
    expect(shownReachable(near, { 'A\u0000h-other': { state: 'connected' } })).toBe(false);
    expect(shownReachable(near, { A: { state: 'connected' } })).toBe(true);
    expect(shownReachable({ projectId: 'A', home, location: null }, { A: { state: 'connected' } })).toBe(false);
  });
});

describe('the locations a project\'s windows are at', () => {
  it('agent windows, terminal records on other hosts and the folders of terminals on the project folder\'s host, each once', () => {
    const home = { hostId: 'local', root: '/a' };
    expect(
      windowLocationsFrom({
        home,
        agents: { x: AGENT_DIR, y: FAR },
        terminals: [terminalOn('A', 'h-other', '/work/far', 'r1'), terminalOn('A', 'h-third', '/srv', 'r2', { hostId: 'h-third', root: '/srv/repo' })],
        folders: { k1: '/elsewhere/repo', k2: '/a/sub', k3: '/agent-dir' },
      }),
    ).toEqual([AGENT_DIR, FAR, { hostId: 'h-third', root: '/srv/repo' }, { hostId: 'local', root: '/elsewhere/repo' }, home]);
    // With no project folder main could key, a kept folder names no host: left out.
    expect(windowLocationsFrom({ home: null, agents: undefined, terminals: [], folders: { k1: '/x' } })).toEqual([]);
  });

  it('read from the stores for a listed project', () => {
    seedProjects([localProject('A', '/a')]);
    useAgentWindowsStore.getState().set('A', new Set(['x']), { x: AGENT_DIR });
    useTerminalWindowsStore.getState().set('A', [terminalOn('A', 'h-other', '/work/far', 'r1')]);
    useTerminalFoldersStore.getState().set('A', { k1: '/elsewhere/repo' });
    expect(windowLocationsOf('A')).toEqual([AGENT_DIR, FAR, { hostId: 'local', root: '/elsewhere/repo' }]);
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
    useWorkspaceTabsStore.getState().setActive('A', 'term:mux:1:w1');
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

  it('a location on another host is read by location; another project\'s home there counts as shown only through the presence that reaches it', () => {
    // B's project folder is on h-other at /work/far; A follows its tab there. B is not connected.
    const b = { ...localProject('B', '/work/far'), home: FAR };
    seedProjects([localProject('A', '/a', { mode: 'follow' }), b], 'A');
    showAgent('A', 'x', FAR);
    const key = keyAt('/work/far', 'h-other');
    // A's own presence is up but not its presence on h-other: nothing reaches the location, so it is addressed
    // through its home project (which fails until one connects; nothing loads it then).
    useSessionStore.setState({ statuses: { A: up } });
    expect(readTargetOf(key)).toEqual({ kind: 'project', projectId: 'B' });
    // A's presence on h-other is up: read by location, whether or not A's project folder is reachable.
    useSessionStore.setState({ statuses: { 'A\u0000h-other': up } });
    expect(readTargetOf(key)).toEqual({ kind: 'location', location: FAR });
    // B connected: its home is read through it, as always.
    useSessionStore.setState({ statuses: { 'A\u0000h-other': up, B: up } });
    expect(readTargetOf(key)).toEqual({ kind: 'project', projectId: 'B' });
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
    useWorkspaceTabsStore.getState().setActive('B', 'term:mux:1:w1');
    expect(shownKeyOf('B')).toBe(keyAt('/b'));
  });
});

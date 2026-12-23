// @vitest-environment jsdom
/**
 * Step 4, P4.5 small pieces: non-blocking navigation (`nav:set`), the New window request the dialog builds, and the
 * ⇧⌘O chord.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';
import { newWindowRequest } from './NewWindowDialog';
import { matchNewWindowShortcut, matchTabShortcut, newWindowShortcutLabel } from '../workspace/tabShortcuts';

function mockApi(nav?: { set: ReturnType<typeof vi.fn> }, mainActive: string | null = 'b') {
  const projects = {
    list: vi.fn().mockResolvedValue([]),
    // Main's active project after the navigation (it sets it before connecting).
    getActive: vi.fn().mockResolvedValue(mainActive),
    activate: vi.fn().mockResolvedValue(undefined),
  };
  (window as unknown as { api: unknown }).api = { projects, ...(nav ? { nav } : {}) };
  return projects;
}

describe('projectsStore.navigate', () => {
  beforeEach(() => useProjectsStore.setState({ projects: [], activeId: 'a', loading: false, error: null }));

  it('shows the project before main answers, and never waits for the connect', async () => {
    let answer!: () => void;
    const nav = { set: vi.fn(() => new Promise<void>((r) => (answer = r))) };
    const projects = mockApi(nav);
    const done = useProjectsStore.getState().navigate('b');
    expect(useProjectsStore.getState().activeId).toBe('b');
    expect(nav.set).toHaveBeenCalledWith({ projectId: 'b' });
    expect(projects.activate).not.toHaveBeenCalled();
    answer();
    await done;
    expect(useProjectsStore.getState().activeId).toBe('b');
  });

  it('a navigation main refuses puts the previous project back (unless the user moved on)', async () => {
    mockApi({ set: vi.fn().mockRejectedValue(new Error('no such project')) });
    await expect(useProjectsStore.getState().navigate('b')).rejects.toThrow('no such project');
    expect(useProjectsStore.getState().activeId).toBe('a');

    let fail!: (e: Error) => void;
    mockApi({ set: vi.fn(() => new Promise<void>((_r, j) => (fail = j))) });
    const first = useProjectsStore.getState().navigate('b');
    useProjectsStore.setState({ activeId: 'c' });
    fail(new Error('late'));
    await expect(first).rejects.toThrow('late');
    expect(useProjectsStore.getState().activeId).toBe('c');
  });

  it('a bridge without nav falls back to the blocking activate', async () => {
    const projects = mockApi();
    await useProjectsStore.getState().navigate('b');
    expect(projects.activate).toHaveBeenCalledWith('b');
  });
});

describe('newWindowRequest', () => {
  it('builds a terminal or agent request, or says what is wrong with the directory', () => {
    expect(newWindowRequest('p1', 'terminal', 'h2', ' /srv ')).toEqual({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv' });
    expect(newWindowRequest('p1', 'codex', 'local', '/r')).toEqual({ projectId: 'p1', hostId: 'local', kind: 'agent', harness: 'codex', directory: '/r' });
    expect(newWindowRequest('p1', 'terminal', 'h2', '  ')).toBe('Enter a directory on that host.');
    expect(newWindowRequest('p1', 'terminal', 'h2', 'srv')).toMatch(/absolute path/);
  });
});

describe('⇧⌘O', () => {
  const ev = (o: Partial<KeyboardEvent>) => ({ key: 'O', metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, ...o }) as KeyboardEvent;
  it('matches primary+Shift+O only, never a repeat, and clashes with no tab chord', () => {
    expect(matchNewWindowShortcut(ev({ metaKey: true }), true)).toBe(true);
    expect(matchNewWindowShortcut(ev({ ctrlKey: true }), false)).toBe(true);
    expect(matchNewWindowShortcut(ev({ ctrlKey: true }), true)).toBe(false);
    expect(matchNewWindowShortcut(ev({ metaKey: true, shiftKey: false }), true)).toBe(false);
    expect(matchNewWindowShortcut(ev({ metaKey: true, repeat: true }), true)).toBe(false);
    expect(matchNewWindowShortcut(ev({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(matchTabShortcut(ev({ metaKey: true }), true)).toBeNull();
    expect(newWindowShortcutLabel(true)).toBe('⇧⌘O');
  });
});

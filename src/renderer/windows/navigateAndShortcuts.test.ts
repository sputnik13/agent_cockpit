// @vitest-environment jsdom
/**
 * Non-blocking navigation (`nav:set`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectsStore } from '@renderer/providerClient/projectsStore';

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

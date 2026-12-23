// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectsStore } from '../providerClient';
import { useHostsStore } from '../hosts/hostsStore';
import { useJumpCueStore } from '../attention/jumpCueStore';
import { registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { findWindowTab, handleLogsGoTo } from './logsGoTo';

/** "Go to window" and "Open Hosts" from the Logs window, handled in the main window (package 15). */

const original = useProjectsStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  resetUnifiedSelectForTest();
  useJumpCueStore.setState({ text: null, seq: 0 });
  useHostsStore.setState({ dialogOpen: false });
});

afterEach(() => {
  vi.useRealTimers();
  useProjectsStore.setState({ projects: original.projects, activeId: original.activeId, activate: original.activate });
});

describe('findWindowTab', () => {
  const order = ['term:control:$1:@3', 'term:mux:9:w2', 'agent:a1', 'term:session::t1'];
  it('finds a terminal by its backend id under any epoch, and an agent by its id', () => {
    expect(findWindowTab(order, '@3', 'terminal')).toBe('term:control:$1:@3');
    expect(findWindowTab(order, 'w2')).toBe('term:mux:9:w2');
    expect(findWindowTab(order, 't1', 'terminal')).toBe('term:session::t1');
    expect(findWindowTab(order, 'a1', 'agent')).toBe('agent:a1');
    expect(findWindowTab(order, 'a1')).toBe('agent:a1');
  });
  it('is null for a window the strip does not list, or of the other kind', () => {
    expect(findWindowTab(order, '@9', 'terminal')).toBeNull();
    expect(findWindowTab(order, 'a1', 'terminal')).toBeNull();
    expect(findWindowTab(order, '@3', 'agent')).toBeNull();
  });
});

describe('handleLogsGoTo', () => {
  it('Open Hosts opens the Hosts dialog', () => {
    handleLogsGoTo({ target: 'hosts' });
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });

  it('switches to the project, then selects the window once its strip lists it', async () => {
    const select = vi.fn();
    const activate = vi.fn(async (id: string) => {
      useProjectsStore.setState({ activeId: id });
    });
    useProjectsStore.setState({ projects: [{ id: 'p1', label: 'api' }, { id: 'p2', label: 'web' }] as never, activeId: 'p2', activate });
    handleLogsGoTo({ target: 'window', projectId: 'p1', window: '@3', windowKind: 'terminal' });
    await vi.advanceTimersByTimeAsync(0);
    expect(activate).toHaveBeenCalledWith('p1');
    expect(select).not.toHaveBeenCalled();
    // The strip mounts a moment later.
    registerUnifiedSelect('p1', { select, order: () => ['term:control:$7:@3'], activeId: () => null });
    await vi.advanceTimersByTimeAsync(150);
    expect(select).toHaveBeenCalledWith('term:control:$7:@3');
    expect(useJumpCueStore.getState().text).toBe('Went to the window in api');
  });

  it('says so when the window is gone or the project is, and never pulls the user back after they moved on', async () => {
    useProjectsStore.setState({ projects: [{ id: 'p1', label: 'api' }] as never, activeId: 'p1' });
    const select = vi.fn();
    registerUnifiedSelect('p1', { select, order: () => ['agent:a9'], activeId: () => null });
    handleLogsGoTo({ target: 'window', projectId: 'p1', window: 'a1', windowKind: 'agent' });
    await vi.advanceTimersByTimeAsync(3500);
    expect(select).not.toHaveBeenCalled();
    expect(useJumpCueStore.getState().text).toBe('That window is no longer open in api');

    handleLogsGoTo({ target: 'window', projectId: 'gone' });
    expect(useJumpCueStore.getState().text).toBe('That project is no longer in the app');

    useJumpCueStore.setState({ text: null });
    const late = vi.fn();
    resetUnifiedSelectForTest();
    handleLogsGoTo({ target: 'window', projectId: 'p1', window: 'a1', windowKind: 'agent' });
    useProjectsStore.setState({ activeId: 'p2' });
    registerUnifiedSelect('p1', { select: late, order: () => ['agent:a1'], activeId: () => null });
    await vi.advanceTimersByTimeAsync(500);
    expect(late).not.toHaveBeenCalled();
    expect(useJumpCueStore.getState().text).toBeNull();
  });
});

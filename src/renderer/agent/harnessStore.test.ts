// @vitest-environment jsdom
/**
 * The Agents panel's tab store (HT2): its own per-project order and active tab,
 * merged from the registry, and untouched by anything that happens to terminal
 * windows (an authoritative `syncFromTmux` prune, a control-session teardown).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentHostInfo } from '@shared/agent/types';

const windowsChanged = vi.hoisted(() => ({ handler: null as null | ((e: { projectId: string }) => void) }));
const api = vi.hoisted(() => {
  const fake = {
    tmuxControl: {
      command: vi.fn(),
      capturePane: vi.fn().mockResolvedValue([]),
      input: vi.fn(),
      resize: vi.fn(),
    },
    events: { onTmux: () => () => {}, onAgent: () => () => {} },
    agent: { list: vi.fn() },
    windows: {
      list: vi.fn().mockResolvedValue([]),
      onChanged: vi.fn((handler: (e: { projectId: string }) => void) => {
        windowsChanged.handler = handler;
        return () => undefined;
      }),
    },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useSessionStore } from '../providerClient';
import { resetControlSession, syncFromTmux, teardownControlSession } from '../tmux/controlSession';
import { useTmuxStore } from '../tmux/tmuxStore';
import { restoreHarnessTabs, useHarnessStore, type HarnessTab } from './harnessStore';
import { useAgentWindowsStore } from './agentWindowsStore';

const P = 'p1';
const tab = (agentId: string, title = agentId): HarnessTab => ({ agentId, title, harness: 'claude', sessionId: null });
const host = (agentId: string): AgentHostInfo => ({
  agentId,
  harness: 'codex',
  root: '/repo',
  title: `T ${agentId}`,
  startedAt: 1,
  sessionId: `s-${agentId}`,
});
const slice = () => useHarnessStore.getState().byProject[P];

beforeEach(() => {
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
  useTmuxStore.getState().reset();
  resetControlSession();
  api.tmuxControl.command.mockReset();
  api.agent.list.mockReset();
  useSessionStore.setState({ statuses: {} });
});

describe('harness tabs', () => {
  it('adds a tab once, activates on request, and keeps the order', () => {
    const { addTab } = useHarnessStore.getState();
    addTab(P, tab('a'), false);
    expect(slice()).toEqual({ tabs: [tab('a')], active: 'a', loaded: false });
    addTab(P, tab('b'), false);
    expect(slice()?.active).toBe('a');
    addTab(P, tab('c'), true);
    addTab(P, tab('a', 'again'), false);
    expect(slice()).toEqual({ tabs: [tab('a'), tab('b'), tab('c')], active: 'c', loaded: false });
  });

  it('closing the active tab hands over to its neighbour', () => {
    const { addTab, removeTab, setActive } = useHarnessStore.getState();
    for (const id of ['a', 'b', 'c']) addTab(P, tab(id), false);
    setActive(P, 'b');
    removeTab(P, 'b');
    expect(slice()).toEqual({ tabs: [tab('a'), tab('c')], active: 'c', loaded: false });
    removeTab(P, 'c');
    expect(slice()?.active).toBe('a');
    removeTab(P, 'a');
    expect(slice()).toEqual({ tabs: [], active: null, loaded: false });
  });

  it('merges the registry without moving or renaming known tabs, and never steals the active tab', () => {
    const { addTab, restore } = useHarnessStore.getState();
    addTab(P, tab('b', 'Mine'), true);
    restore(P, [host('a'), host('b'), host('c')]);
    expect(slice()?.tabs.map((t) => [t.agentId, t.title])).toEqual([
      ['b', 'Mine'],
      ['a', 'T a'],
      ['c', 'T c'],
    ]);
    expect(slice()?.active).toBe('b');
    expect(slice()?.tabs[1]).toMatchObject({ harness: 'codex', sessionId: 's-a' });
  });

  it('keeps projects apart and drops one on disconnect or eviction only', () => {
    const { addTab, clearForDisconnect, evict } = useHarnessStore.getState();
    addTab(P, tab('a'), true);
    addTab('p2', tab('a'), true);
    clearForDisconnect(P);
    expect(useHarnessStore.getState().byProject).toEqual({ p2: { tabs: [tab('a')], active: 'a', loaded: false } });
    evict('p2');
    expect(useHarnessStore.getState().byProject).toEqual({});
  });

  it('restores from main only while the project is connected', async () => {
    api.agent.list.mockResolvedValue([host('a')]);
    await restoreHarnessTabs(P);
    expect(slice()).toBeUndefined();
    useSessionStore.setState({ statuses: { [P]: { state: 'connected', since: '' } as never } });
    await restoreHarnessTabs(P);
    expect(slice()?.tabs.map((t) => t.agentId)).toEqual(['a']);
    api.agent.list.mockRejectedValue(new Error('agent sessions are available for local projects only'));
    await restoreHarnessTabs(P);
    expect(slice()?.tabs.map((t) => t.agentId)).toEqual(['a']);
  });

  it('is loaded only after a restore settles (empty included) and not when the listing throws', async () => {
    useSessionStore.setState({ statuses: { [P]: { state: 'connected', since: '' } as never } });
    api.agent.list.mockRejectedValue(new Error('boom'));
    await restoreHarnessTabs(P);
    expect(slice()?.loaded ?? false).toBe(false);
    api.agent.list.mockResolvedValue([]);
    await restoreHarnessTabs(P);
    expect(slice()?.loaded).toBe(true);
    useHarnessStore.getState().clearForDisconnect(P);
    expect(slice()?.loaded ?? false).toBe(false);
  });
});

describe('a failed registry listing', () => {
  it('is recorded for the start-state gate without making the slice loaded; a later success or a clear removes it', async () => {
    useSessionStore.setState({ statuses: { [P]: { state: 'connected', since: '' } as never } });
    api.agent.list.mockRejectedValue(new Error('boom'));
    await restoreHarnessTabs(P);
    expect(useHarnessStore.getState().listFailed[P]).toBe(true);
    expect(slice()?.loaded ?? false).toBe(false);
    api.agent.list.mockResolvedValue([]);
    await restoreHarnessTabs(P);
    expect(useHarnessStore.getState().listFailed[P]).toBeUndefined();
    expect(slice()?.loaded).toBe(true);
    useHarnessStore.getState().markListFailed(P);
    useHarnessStore.getState().clearForDisconnect(P);
    expect(useHarnessStore.getState().listFailed[P]).toBeUndefined();
  });
});

describe('terminal windows never touch harness tabs (HT2)', () => {
  it('an authoritative syncFromTmux prune and a control-session teardown leave them as they are', async () => {
    const { addTab } = useHarnessStore.getState();
    addTab(P, tab('a'), false);
    addTab(P, tab('b'), true);
    const before = useHarnessStore.getState().byProject;

    const tmux = useTmuxStore.getState();
    tmux.setActiveProject(P);
    tmux.applyNotification(P, { type: 'window-add', windowId: '@1' });
    tmux.applyNotification(P, { type: 'window-add', windowId: '@2' });
    // The live session lists only @1: @2 is pruned.
    api.tmuxControl.command.mockImplementation(async (args: string) =>
      args.startsWith('list-windows -F "#{window_id} #{window_name}"')
        ? { num: 1, error: false, lines: ['@1 zsh'] }
        : { num: 1, error: false, lines: [] },
    );
    await syncFromTmux(P);
    expect(useTmuxStore.getState().byProject[P]?.windowOrder).toEqual(['@1']);
    expect(useHarnessStore.getState().byProject).toBe(before);

    teardownControlSession(P);
    expect(useHarnessStore.getState().byProject).toBe(before);
    expect(slice()).toEqual({ tabs: [tab('a'), tab('b')], active: 'b', loaded: false });
  });
});

describe('pending (not yet started) tabs', () => {
  const pending = (id: string) => ({
    ...tab(id),
    pending: { cwd: '/repo', phase: 'asking' as const },
  });

  it('patches only a pending tab', () => {
    const { addTab, patchPending } = useHarnessStore.getState();
    addTab(P, tab('real'), false);
    addTab(P, pending('pending-1'), true);
    patchPending(P, 'pending-1', { phase: 'starting' });
    patchPending(P, 'real', { phase: 'starting' });
    expect(slice()?.tabs.find((t) => t.agentId === 'pending-1')?.pending).toEqual({ cwd: '/repo', phase: 'starting' });
    expect(slice()?.tabs.find((t) => t.agentId === 'real')?.pending).toBeUndefined();
  });

  it('replaces a tab in place, keeping its position and active status', () => {
    const { addTab, replaceTab } = useHarnessStore.getState();
    addTab(P, tab('first'), false);
    addTab(P, pending('pending-1'), true);
    addTab(P, tab('last'), false);
    addTab(P, tab('last'), false);
    replaceTab(P, 'pending-1', tab('host-9'));
    expect(slice()?.tabs.map((t) => t.agentId)).toEqual(['first', 'host-9', 'last']);
    expect(slice()?.active).toBe('host-9');
    replaceTab(P, 'gone', tab('x'));
    expect(slice()?.tabs).toHaveLength(3);
  });

  it('is never restored from, nor kept by, the registry listing', () => {
    const { addTab, restore } = useHarnessStore.getState();
    addTab(P, pending('pending-1'), true);
    restore(P, []);
    expect(slice()?.tabs.map((t) => t.agentId)).toEqual(['pending-1']);
  });
});

describe('main\'s window records (P4.4)', () => {
  const record = (id: string) => ({ id, projectId: P, kind: 'agent' as const, hostId: 'local', directory: '/repo', harness: 'codex' as const, title: null });
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('are read with the listing, and a record the slice lacks lists again; one it has, or an unconnected project, does not', async () => {
    useSessionStore.setState({ statuses: { [P]: { state: 'connected' } as never } });
    api.agent.list.mockResolvedValue([host('a')]);
    api.windows.list.mockResolvedValue([record('a')]);
    await restoreHarnessTabs(P);
    await settle();
    expect([...useAgentWindowsStore.getState().byProject[P]!]).toEqual(['a']);
    expect(api.agent.list).toHaveBeenCalledTimes(1);
    // A change that adds nothing new to the slice (a rename) lists nothing.
    windowsChanged.handler!({ projectId: P });
    await settle();
    expect(api.agent.list).toHaveBeenCalledTimes(1);
    // Main recorded a tab on its own (a pass adopted a session): the slice lists again and shows it.
    api.windows.list.mockResolvedValue([record('a'), record('b')]);
    api.agent.list.mockResolvedValue([host('a'), host('b')]);
    windowsChanged.handler!({ projectId: P });
    await settle();
    await settle();
    expect(api.agent.list).toHaveBeenCalledTimes(2);
    expect(slice()?.tabs.map((t) => t.agentId)).toEqual(['a', 'b']);
    // Not connected: the record is read, nothing is listed.
    useSessionStore.setState({ statuses: { [P]: { state: 'disconnected' } as never } });
    api.windows.list.mockResolvedValue([record('a'), record('b'), record('c')]);
    windowsChanged.handler!({ projectId: P });
    await settle();
    expect(api.agent.list).toHaveBeenCalledTimes(2);
    expect(useAgentWindowsStore.getState().byProject[P]?.has('c')).toBe(true);
  });
});

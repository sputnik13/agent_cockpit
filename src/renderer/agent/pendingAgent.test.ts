import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  consentCheck: vi.fn(),
  consentRecord: vi.fn(),
  start: vi.fn(),
  close: vi.fn(),
}));
vi.mock('../providerClient', () => ({
  agentCockpit: { agent: api },
  useSessionStore: { getState: () => ({ statuses: {} }) },
}));

import { useHarnessStore } from './harnessStore';
import { useDraftStore } from './draftStore';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { cancelPending, openPendingAgent, resolvePending, startPending } from './pendingAgent';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';

const P = 'p1';
const tabs = () => useHarnessStore.getState().byProject[P]?.tabs ?? [];

beforeEach(() => {
    installFakeLocalStorage();
  useHarnessStore.setState({ byProject: {} });
  useWorkspaceTabsStore.setState({ byProject: {} });
  api.consentCheck.mockReset().mockResolvedValue({ consented: true, path: '/r' });
  api.consentRecord.mockReset().mockResolvedValue('/r');
  api.start.mockReset().mockResolvedValue('host-1');
  api.close.mockReset().mockResolvedValue(undefined);
});

function deferred<T>(): { promise: Promise<T>; resolve(v: T): void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('pending agent flow', () => {
  it('confirms the displayed project profile before a quick start even with existing directory consent', async () => {
    const profile = { hostId: 'local', key: 'CONTENT', generation: 'new', namespace: 'named', codexAccountReady: true };
    const previewLaunchProfile = vi.fn().mockResolvedValue(profile);
    Object.assign(api, { previewLaunchProfile });
    try {
      const id = openPendingAgent(P, 'codex', '/r');
      await vi.waitFor(() => expect(tabs()[0]?.pending).toMatchObject({ phase: 'asking', launchProfile: profile }));
      expect(api.start).not.toHaveBeenCalled();
      await startPending(P, id);
      expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ launchProfile: { expected: profile } }));
    } finally {
      Reflect.deleteProperty(api, 'previewLaunchProfile');
    }
  });

  it('a double Try again starts exactly one host', async () => {
    api.start.mockRejectedValueOnce(new Error('spawn failed'));
    const id = openPendingAgent(P, 'claude', '/r');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('error'));
    const gate = deferred<{ consented: boolean; path: string }>();
    api.consentCheck.mockReturnValue(gate.promise);
    api.start.mockClear();
    const first = resolvePending(P, id);
    const second = resolvePending(P, id); // the second click lands while the first is in flight
    gate.resolve({ consented: true, path: '/r' });
    await Promise.all([first, second]);
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.consentCheck).toHaveBeenCalledTimes(2); // the failed first open + one retry
  });

  it('unique ids across loads: no id repeats a previous pending id (stale persisted keys cannot collide)', () => {
    const a = openPendingAgent(P, 'claude', '/r');
    cancelPending(P, a);
    const b = openPendingAgent(P, 'claude', '/r');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^pending-.{6,}/);
    expect(a).not.toBe('pending-1');
  });

  it('a draft attached to a pending tab follows it to the session it becomes, and goes with a cancelled one', async () => {
    api.consentCheck.mockResolvedValue({ consented: false, path: '/r' });
    const id = openPendingAgent(P, 'claude', '/r');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('asking'));
    useDraftStore.getState().append(P, id, 'quoted block');
    await startPending(P, id);
    await vi.waitFor(() => expect(tabs()[0]?.agentId).toBe('host-1'));
    expect(useDraftStore.getState().byKey).toEqual({ [`${P} host-1`]: 'quoted block' });
    // A cancelled pending tab takes its draft with it (nothing to move).
    api.consentCheck.mockResolvedValue({ consented: false, path: '/r' });
    const other = openPendingAgent(P, 'codex', '/r');
    useDraftStore.getState().append(P, other, 'lost');
    cancelPending(P, other);
    expect(Object.keys(useDraftStore.getState().byKey)).toEqual([`${P} host-1`]);
  });

  it('a pending tab key is never persisted (order or active), the real one is after the swap', async () => {
    api.consentCheck.mockResolvedValue({ consented: false, path: '/r' });
    const id = openPendingAgent(P, 'claude', '/r');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('asking'));
    useWorkspaceTabsStore.getState().setOrder(P, ['term:control:e:@1', `agent:${id}`]);
    useWorkspaceTabsStore.getState().setActive(P, `agent:${id}`);
    const saved = JSON.parse(localStorage.getItem('agent-cockpit:tabs:p1')!);
    expect(JSON.stringify(saved)).not.toContain('pending');
    expect(saved.order).toEqual(['term:control:e:@1']);
    expect(saved.active).toBeNull();
  });

  it('a refusal for consent after the host start request returns to the disclosure, not an error', async () => {
    api.start.mockRejectedValue(new Error('Error invoking remote method: agent-consent-required: x'));
    openPendingAgent(P, 'claude', '/r');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('asking'));
    expect(tabs()[0]?.pending?.error ?? '').toBe('');
  });

  it('a host that restoreHarnessTabs already added is not duplicated by the swap', async () => {
    const gate = deferred<string>();
    api.start.mockReturnValue(gate.promise);
    openPendingAgent(P, 'claude', '/r');
    await vi.waitFor(() => expect(api.start).toHaveBeenCalled());
    // The registry listing lands first and adds the same host.
    useHarnessStore.getState().restore(P, [
      { agentId: 'host-1', title: 'Claude', root: '/r', harness: 'claude', sessionId: null } as never,
    ]);
    expect(tabs().map((t) => t.agentId)).toHaveLength(2);
    gate.resolve('host-1');
    await vi.waitFor(() => expect(tabs().map((t) => t.agentId)).toEqual(['host-1']));
  });
});

describe('pending agent flow: a split beside a terminal pane (cockpit mux)', () => {
  it('the requested place travels to agent:start; a plain agent sends none (new tab behaviour as today)', async () => {
    openPendingAgent(P, 'claude', '/r', { paneId: 'p-7', direction: 'horizontal' });
    await vi.waitFor(() => expect(api.start).toHaveBeenCalledTimes(1));
    expect(api.start).toHaveBeenLastCalledWith({
      projectId: P,
      cwd: '/r',
      harness: 'claude',
      title: 'Claude',
      place: { paneId: 'p-7', direction: 'horizontal' },
    });
    openPendingAgent(P, 'codex', '/r');
    await vi.waitFor(() => expect(api.start).toHaveBeenCalledTimes(2));
    expect(api.start.mock.calls[1]![0]).not.toHaveProperty('place');
  });
});

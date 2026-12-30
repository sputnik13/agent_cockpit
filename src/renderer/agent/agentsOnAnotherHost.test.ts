// @vitest-environment jsdom
/**
 * Agent tabs of a project's presence on a host other than its own folder's, in the renderer's real stores
 * (docs/ARCHITECTURE.md "Agents on Any Host"): each presence lists, feeds and forgets only its own tabs; a status
 * is taken only while the session's OWN presence is connected; and a new agent tab asked for a host that is down
 * waits, starts once that host connected (its folder checked first), or ends with its reason.
 *
 * Project `p1` has its folder on this computer (`local`) and a presence on `h2`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAttention } from '@shared/agent/attention';
import type { AgentHostInfo } from '@shared/agent/types';
import { terminalScopeId } from '@shared/hostProject/scope';

const api = vi.hoisted(() => {
  const fake = {
    events: { onAgent: () => () => {}, onAgentStatus: () => () => {} },
    agent: {
      list: vi.fn(),
      statusWatch: vi.fn(),
      consentCheck: vi.fn(),
      consentRecord: vi.fn(),
      start: vi.fn(),
      close: vi.fn(),
    },
    windows: { list: vi.fn(), onChanged: vi.fn(() => () => undefined), create: vi.fn() },
    folders: { check: vi.fn() },
    muxSessions: { topology: vi.fn() },
    terminal: { harnessInfo: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useSessionStore } from '../providerClient';
import { localProject, seedProjects, terminalOn } from '../testing/locationFixtures';
import { offHomeTabId } from '../windows/offHomeTabs';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { applyScopeStatus } from '../windows/scopeStatusStore';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { agentAwayHost, restoreHarnessTabs, useHarnessStore, type HarnessTab } from './harnessStore';
import { useAgentWindowsStore } from './agentWindowsStore';
import { handleStatusPush, resetAttentionForTest, useAttentionStore, watchAttention } from './attentionStore';
import { agentPresenceConnected, agentPresenceKey, recordedAwayHost } from './agentPresence';
import { cancelPending, openPendingAgent, resetPendingAgentsForTest, resolvePending, startPending } from './pendingAgent';

const P = 'p1';
const AWAY = 'h2';
const S2 = terminalScopeId(P, AWAY, 'local') as string;

const host = (agentId: string, root = '/srv/app'): AgentHostInfo => ({ agentId, harness: 'codex', root, title: `T ${agentId}`, startedAt: 1, sessionId: `s-${agentId}` });
const att = (rev: number, state: AgentAttention['state'] = 'idle'): AgentAttention => ({ state, pending: 0, title: null, rev, link: 'attached' });
const tabs = (): HarnessTab[] => useHarnessStore.getState().byProject[P]?.tabs ?? [];
const ids = (): string[] => tabs().map((t) => t.agentId);
const attention = (agentId: string): AgentAttention | undefined => useAttentionStore.getState().byProject[P]?.byAgent[agentId];
const home = (state: 'connected' | 'disconnected'): void =>
  useSessionStore.setState((s) => ({ statuses: { ...s.statuses, [P]: { state, since: '' } as never } }));
const away = (state: 'connected' | 'disconnected' | 'connecting' | 'failed'): void =>
  applyScopeStatus({ scopeId: S2, projectId: P, hostId: AWAY, status: { state, since: state } as never });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};
/** Main's records: `a-home` on the project folder's host, `a-far` on the other host. */
const records = (): void =>
  useAgentWindowsStore.getState().set(P, new Set(['a-home', 'a-far']), {}, {
    'a-home': { hostId: 'local', directory: '/repo', harness: 'codex', title: 'Home' },
    'a-far': { hostId: AWAY, directory: '/srv/app', harness: 'codex', title: 'Far' },
  });

beforeEach(() => {
  installFakeLocalStorage();
  resetPendingAgentsForTest();
  resetAttentionForTest();
  seedProjects([localProject(P, '/repo')], P);
  useSessionStore.setState({ statuses: {} });
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
  useAgentWindowsStore.setState({ byProject: {}, locations: {}, facts: {} });
  useWorkspaceTabsStore.setState({ byProject: {} });
  api.agent.list.mockReset().mockImplementation(async (_p: string, hostId?: string) => (hostId === AWAY ? [host('a-far')] : [host('a-home', '/repo')]));
  api.agent.statusWatch.mockReset().mockImplementation(async (_p: string, hostId?: string) => [
    { agentId: hostId === AWAY ? 'a-far' : 'a-home', attention: att(1) },
  ]);
  api.agent.consentCheck.mockReset().mockResolvedValue({ consented: true, path: '/srv/app' });
  api.agent.consentRecord.mockReset().mockResolvedValue('/srv/app');
  api.agent.start.mockReset().mockResolvedValue('a-new');
  api.agent.close.mockReset().mockResolvedValue(undefined);
  api.windows.list.mockReset().mockResolvedValue([]);
  api.windows.create.mockReset().mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' });
  api.folders.check.mockReset().mockResolvedValue({ ok: true, git: null });
  api.muxSessions.topology.mockReset().mockRejectedValue(new Error('no topology in this test'));
  api.terminal.harnessInfo.mockReset().mockResolvedValue(null);
});

describe('which presence an agent tab is on', () => {
  it('main’s record decides; with no record, the host the tab was opened for; the project folder’s host is no "other" host', () => {
    records();
    expect(recordedAwayHost(P, 'a-far')).toBe(AWAY);
    expect(recordedAwayHost(P, 'a-home')).toBeNull();
    expect(recordedAwayHost(P, 'a-unknown')).toBeNull();
    expect(agentAwayHost(P, 'a-far')).toBe(AWAY);
    // A tab the renderer opened itself, before main's record was read.
    useHarnessStore.getState().addTab(P, { agentId: 'a-own', title: 't', harness: 'codex', sessionId: null, hostId: AWAY }, false);
    expect(agentAwayHost(P, 'a-own')).toBe(AWAY);
    expect(agentAwayHost(P, 'a-home')).toBeNull();
    // The presence key is the project id on the project folder's host and the scope id on another: never stored.
    expect(agentPresenceKey(P, null)).toBe(P);
    expect(agentPresenceKey(P, AWAY)).toBe(S2);
  });
});

describe('each presence lists and forgets only its own agent tabs', () => {
  it('the other host’s connect lists ITS sessions as tabs on that host; the project folder’s listing state is not touched', async () => {
    home('connected');
    await restoreHarnessTabs(P);
    expect(ids()).toEqual(['a-home']);
    expect(useHarnessStore.getState().byProject[P]?.loaded).toBe(true);
    away('connected');
    await flush();
    expect(api.agent.list).toHaveBeenCalledWith(P, AWAY);
    expect(api.agent.statusWatch).toHaveBeenCalledWith(P, AWAY);
    expect(tabs().map((t) => [t.agentId, t.hostId])).toEqual([['a-home', undefined], ['a-far', AWAY]]);
    expect(tabs()[1]).toMatchObject({ cwd: '/srv/app', harness: 'codex', title: 'T a-far' });
    expect(attention('a-far')).toMatchObject({ rev: 1 });
  });

  it('a listing of the other host before the project folder’s never marks the project listed (its tabs are not authoritative yet)', async () => {
    away('connected');
    await flush();
    expect(tabs().map((t) => [t.agentId, t.hostId])).toEqual([['a-far', AWAY]]);
    expect(useHarnessStore.getState().byProject[P]?.loaded).toBe(false);
    // A failed listing there does not mark the project's own listing failed either.
    api.agent.list.mockRejectedValueOnce(new Error('gone'));
    await restoreHarnessTabs(P, AWAY);
    expect(useHarnessStore.getState().listFailed[P]).toBeUndefined();
  });

  it('the other host going down forgets only the tabs on it; the project folder’s tabs, statuses and listing stay', async () => {
    home('connected');
    await restoreHarnessTabs(P);
    await watchAttention(P);
    away('connected');
    await flush();
    expect(ids()).toEqual(['a-home', 'a-far']);
    useHarnessStore.getState().setActive(P, 'a-far');
    away('disconnected');
    expect(ids()).toEqual(['a-home']);
    expect(useHarnessStore.getState().byProject[P]).toMatchObject({ active: 'a-home', loaded: true });
    expect(attention('a-far')).toBeUndefined();
    expect(attention('a-home')).toMatchObject({ rev: 1 });
    // Back: listed again, once.
    away('connected');
    await flush();
    expect(ids()).toEqual(['a-home', 'a-far']);
  });

  it('the project folder’s host going down leaves the tabs on the other host as they are', async () => {
    home('connected');
    await restoreHarnessTabs(P);
    await watchAttention(P);
    away('connected');
    await flush();
    // What `panelDataSync` runs on the project folder's disconnect edge, in its order.
    const here = (agentId: string): boolean => agentAwayHost(P, agentId) === null;
    useAttentionStore.getState().clearForDisconnect(P, here);
    useHarnessStore.getState().clearForDisconnect(P);
    home('disconnected');
    expect(tabs().map((t) => [t.agentId, t.hostId])).toEqual([['a-far', AWAY]]);
    expect(useHarnessStore.getState().byProject[P]?.loaded).toBe(false);
    expect(attention('a-far')).toMatchObject({ rev: 1 });
    expect(attention('a-home')).toBeUndefined();
    // With no tab left anywhere the project's slice goes as before.
    away('disconnected');
    useHarnessStore.getState().clearForDisconnect(P);
    expect(useHarnessStore.getState().byProject[P]).toBeUndefined();
  });

  it('a listing in flight across that presence’s disconnect brings nothing back', async () => {
    let release!: (hosts: AgentHostInfo[]) => void;
    api.agent.list.mockImplementation(() => new Promise<AgentHostInfo[]>((r) => (release = r)));
    away('connected');
    away('disconnected');
    release([host('a-far')]);
    await flush();
    expect(ids()).toEqual([]);
  });
});

describe('a status is taken only while the session’s own presence is connected', () => {
  it('a session on the other host: its presence decides, never the project folder’s', () => {
    records();
    home('connected');
    // The other host is not connected: a push for its session is dropped although the project is connected.
    handleStatusPush({ projectId: P, agentId: 'a-far', attention: att(3, 'needs-you') });
    expect(attention('a-far')).toBeUndefined();
    handleStatusPush({ projectId: P, agentId: 'a-home', attention: att(3, 'running') });
    expect(attention('a-home')).toMatchObject({ rev: 3 });
    // Connected there, with the project folder's host down: taken.
    away('connected');
    home('disconnected');
    handleStatusPush({ projectId: P, agentId: 'a-far', attention: att(4, 'needs-you') });
    expect(attention('a-far')).toMatchObject({ rev: 4, state: 'needs-you' });
    handleStatusPush({ projectId: P, agentId: 'a-home', attention: att(5, 'running') });
    expect(attention('a-home')).toMatchObject({ rev: 3 });
    expect(agentPresenceConnected(P, AWAY)).toBe(true);
    expect(agentPresenceConnected(P, null)).toBe(false);
  });
});

describe('the first statuses of a presence are taken only while THAT presence is connected', () => {
  it('the other host’s feed: answered after that host went down, nothing is applied although the project folder’s host is connected; and the reverse', async () => {
    records();
    home('connected');
    away('connected');
    await flush();
    resetAttentionForTest();
    // The answer arrives after that presence went down.
    let answer!: (entries: Array<{ agentId: string; attention: AgentAttention }>) => void;
    api.agent.statusWatch.mockImplementation(() => new Promise((r) => (answer = r)));
    const watching = watchAttention(P, AWAY);
    away('disconnected');
    answer([{ agentId: 'a-far', attention: att(7, 'needs-you') }]);
    await watching;
    expect(attention('a-far')).toBeUndefined();
    // Connected there with the project folder's host down: its statuses are taken.
    away('connected');
    await flush();
    home('disconnected');
    api.agent.statusWatch.mockResolvedValue([{ agentId: 'a-far', attention: att(8, 'needs-you') }]);
    await watchAttention(P, AWAY);
    expect(attention('a-far')).toMatchObject({ rev: 8 });
  });
});

describe('T-CH19 (agent): a new agent tab for a host that is down waits, starts on connect, or ends with its reason', () => {
  // No session runs on either host yet: the listing a connect makes brings no tab of its own.
  beforeEach(() => void api.agent.list.mockResolvedValue([]));

  it('waits without asking main for an approval or a start; the host is asked for at once; the tab is on that host', async () => {
    home('connected');
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await flush();
    expect(tabs()).toMatchObject([{ agentId: id, harness: 'codex', hostId: AWAY, cwd: '/srv/app', pending: { phase: 'waiting', waited: true, cwd: '/srv/app' } }]);
    expect(useWorkspaceTabsStore.getState().byProject[P]?.active).toBe(`agent:${id}`);
    // The attach a create does, with no window made.
    expect(api.windows.create).toHaveBeenCalledWith({ projectId: P, hostId: AWAY, kind: 'terminal', directory: '/srv/app', connectOnly: true });
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(api.agent.consentCheck).not.toHaveBeenCalled();
    expect(api.agent.start).not.toHaveBeenCalled();
    // "Try again" while it is still down asks nothing either.
    await resolvePending(P, id);
    expect(tabs()[0]?.pending?.phase).toBe('waiting');
    expect(api.agent.consentCheck).not.toHaveBeenCalled();
  });

  it('opens on connect: the folder is checked on that host, then the approval, then the start, each naming the host; the tab keeps its place', async () => {
    home('connected');
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await flush();
    const order: string[] = [];
    api.folders.check.mockImplementation(async () => (order.push('folder'), { ok: true, git: null }));
    api.agent.consentCheck.mockImplementation(async () => (order.push('consent'), { consented: true, path: '/srv/app' }));
    api.agent.start.mockImplementation(async () => (order.push('start'), 'a-new'));
    // By any route (the offline card's Reconnect, the status bar, Hosts): only the presence's status matters.
    away('connecting');
    await flush();
    expect(order).toEqual([]);
    away('connected');
    await vi.waitFor(() => expect(ids()).toContain('a-new'));
    expect(order).toEqual(['folder', 'consent', 'start']);
    expect(api.folders.check).toHaveBeenCalledWith({ projectId: P, hostId: AWAY, path: '/srv/app' });
    expect(api.agent.consentCheck).toHaveBeenCalledWith('codex', '/srv/app', P, AWAY);
    expect(api.agent.start).toHaveBeenCalledTimes(1);
    expect(api.agent.start).toHaveBeenCalledWith({ projectId: P, hostId: AWAY, cwd: '/srv/app', harness: 'codex', title: 'Codex' });
    expect(tabs().find((t) => t.agentId === 'a-new')).toMatchObject({ hostId: AWAY, cwd: '/srv/app' });
    expect(tabs().find((t) => t.agentId === 'a-new')?.pending).toBeUndefined();
    expect(ids()).not.toContain(id);
    expect(useWorkspaceTabsStore.getState().byProject[P]?.active).toBe('agent:a-new');
  });

  it('on connect an unapproved folder is asked about IN THE TAB; Start records the approval for that host and starts there', async () => {
    home('connected');
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/srv/app' });
    const id = openPendingAgent(P, 'claude', '/srv/app', undefined, AWAY);
    away('connected');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('asking'));
    expect(api.agent.start).not.toHaveBeenCalled();
    await startPending(P, id);
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/srv/app', P, AWAY);
    expect(api.agent.start).toHaveBeenCalledWith(expect.objectContaining({ projectId: P, hostId: AWAY, cwd: '/srv/app', harness: 'claude' }));
    expect(ids()).toEqual(['a-new']);
  });

  it('ends with its reason: a folder that is not on that host is said in the tab; no approval is asked and nothing starts', async () => {
    home('connected');
    api.folders.check.mockResolvedValue({ ok: false, reason: 'missing', message: 'There is no folder /srv/app on build-box.' });
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    away('connected');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('error'));
    expect(tabs()[0]?.pending?.error).toBe('There is no folder /srv/app on build-box.');
    expect(api.agent.consentCheck).not.toHaveBeenCalled();
    expect(api.agent.start).not.toHaveBeenCalled();
    // Closing the tab that ended asks main for nothing (no session was made).
    cancelPending(P, id);
    expect(ids()).toEqual([]);
    expect(api.agent.close).not.toHaveBeenCalled();
  });

  it('ends with its reason: a host main will never connect (not a host that is merely down) is said at once', async () => {
    home('connected');
    api.windows.create.mockResolvedValue({ ok: false, reason: 'unknown-host', message: 'That host is not in the host list.' });
    openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('error'));
    expect(tabs()[0]?.pending?.error).toBe('That host is not in the host list.');
    expect(api.agent.start).not.toHaveBeenCalled();
  });

  it('starts when ITS host connects although the project folder’s host is down; the project folder’s host connecting alone starts nothing', async () => {
    home('disconnected');
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await flush();
    expect(tabs()[0]?.pending?.phase).toBe('waiting');
    // Another presence of the project connecting is not this tab's host.
    home('connected');
    await flush();
    expect(tabs().find((t) => t.agentId === id)?.pending?.phase).toBe('waiting');
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(api.agent.start).not.toHaveBeenCalled();
    home('disconnected');
    away('connected');
    await vi.waitFor(() => expect(ids()).toContain('a-new'));
    expect(api.agent.start).toHaveBeenCalledWith({ projectId: P, hostId: AWAY, cwd: '/srv/app', harness: 'codex', title: 'Codex' });
  });

  it('the host dropping again leaves the waiting tab (nothing runs for it), and it starts when the host is back', async () => {
    home('connected');
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await flush();
    away('failed');
    expect(ids()).toEqual([id]);
    expect(tabs()[0]?.pending?.phase).toBe('waiting');
    away('connected');
    await vi.waitFor(() => expect(ids()).toEqual(['a-new']));
    expect(api.agent.start).toHaveBeenCalledTimes(1);
  });

  it('a closed waiting tab starts nothing when its host connects', async () => {
    home('connected');
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await flush();
    cancelPending(P, id);
    away('connected');
    await flush();
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(api.agent.start).not.toHaveBeenCalled();
    expect(ids()).toEqual([]);
  });

  it('the project folder’s own host down: a tab that names it waits for the project, not for another host', async () => {
    const id = openPendingAgent(P, 'codex', '/repo', undefined, 'local');
    await flush();
    expect(tabs()[0]).toMatchObject({ agentId: id, pending: { phase: 'waiting' } });
    expect(tabs()[0]?.hostId).toBeUndefined();
    expect(api.windows.create).toHaveBeenCalledWith({ projectId: P, hostId: 'local', kind: 'terminal', directory: '/repo', connectOnly: true });
    // The other host connecting is not its host.
    away('connected');
    await flush();
    expect(api.agent.start).not.toHaveBeenCalled();
    home('connected');
    await vi.waitFor(() => expect(api.agent.start).toHaveBeenCalledTimes(1));
    // The project folder's presence is the ambient-free home form: no host named to main's agent calls.
    expect(api.agent.consentCheck).toHaveBeenCalledWith('codex', '/repo', P);
    expect(api.agent.start).toHaveBeenCalledWith({ projectId: P, cwd: '/repo', harness: 'codex', title: 'Codex' });
    expect(api.folders.check).toHaveBeenCalledWith({ projectId: P, hostId: 'local', path: '/repo' });
  });

  it('a host that is connected is not waited for: asked at once, with the host named, and no folder check of its own', async () => {
    home('connected');
    away('connected');
    await flush();
    api.windows.create.mockClear();
    openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY);
    await vi.waitFor(() => expect(api.agent.start).toHaveBeenCalledTimes(1));
    expect(api.windows.create).not.toHaveBeenCalled();
    expect(api.folders.check).not.toHaveBeenCalled();
    expect(api.agent.consentCheck).toHaveBeenCalledWith('codex', '/srv/app', P, AWAY);
  });
});

describe('"Open in terminal" on a host that is down: the waiting tab opens the harness in a terminal there', () => {
  const record = terminalOn(P, AWAY, '/srv/app', 'rec-1');
  const terminalTab = offHomeTabId(record);
  /** Main: a connect alone is refused while the host is down; a create with a harness makes the window. */
  const mainCreates = (refusal?: { reason: string; message: string }): void =>
    void api.windows.create.mockImplementation(async (req: { connectOnly?: boolean }) =>
      req.connectOnly
        ? { ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' }
        : refusal
          ? { ok: false, ...refusal }
          : { ok: true, kind: 'terminal', hostId: AWAY, scopeId: S2, directory: '/srv/app', terminalId: record.backendRef, window: record },
    );
  const harnessCreates = (): unknown[] => api.windows.create.mock.calls.filter(([req]) => (req as { harnessTerminal?: unknown }).harnessTerminal);
  beforeEach(() => {
    api.agent.list.mockResolvedValue([]);
    mainCreates();
  });

  it('waits like a native tab (the connect asked for, nothing else); on connect: folder, approval, then main creates the harness window there', async () => {
    home('connected');
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY, 'terminal');
    useWorkspaceTabsStore.getState().setOrder(P, ['term:mux:e:@1', `agent:${id}`, 'agent:a-other']);
    useWorkspaceTabsStore.getState().setActive(P, `agent:${id}`);
    await flush();
    expect(tabs()).toMatchObject([{ agentId: id, hostId: AWAY, pending: { phase: 'waiting', waited: true, view: 'terminal' } }]);
    expect(api.windows.create).toHaveBeenCalledWith({ projectId: P, hostId: AWAY, kind: 'terminal', directory: '/srv/app', connectOnly: true });
    expect(harnessCreates()).toEqual([]);
    expect(api.agent.consentCheck).not.toHaveBeenCalled();
    const order: string[] = [];
    api.folders.check.mockImplementation(async () => (order.push('folder'), { ok: true, git: null }));
    api.agent.consentCheck.mockImplementation(async () => (order.push('consent'), { consented: true, path: '/srv/app' }));
    away('connected');
    await vi.waitFor(() => expect(ids()).toEqual([]));
    expect(order).toEqual(['folder', 'consent']);
    expect(api.folders.check).toHaveBeenCalledWith({ projectId: P, hostId: AWAY, path: '/srv/app' });
    expect(api.agent.consentCheck).toHaveBeenCalledWith('codex', '/srv/app', P, AWAY);
    // Main creates the window on THAT host, running the harness (its gate checks the approval and the executable there).
    expect(harnessCreates()).toEqual([[{ projectId: P, hostId: AWAY, kind: 'terminal', directory: '/srv/app', harnessTerminal: { harness: 'codex' } }]]);
    // No native session was started, and the terminal tab took the pending tab's place and the selection.
    expect(api.agent.start).not.toHaveBeenCalled();
    expect(useWorkspaceTabsStore.getState().byProject[P]).toMatchObject({ order: ['term:mux:e:@1', terminalTab, 'agent:a-other'], active: terminalTab });
  });

  it('an unapproved folder is asked about IN THE TAB; its button records the approval for that host, then main creates the window', async () => {
    home('connected');
    api.agent.consentCheck.mockResolvedValue({ consented: false, path: '/srv/app' });
    const id = openPendingAgent(P, 'claude', '/srv/app', undefined, AWAY, 'terminal');
    away('connected');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('asking'));
    expect(harnessCreates()).toEqual([]);
    await startPending(P, id);
    expect(api.agent.consentRecord).toHaveBeenCalledWith('claude', '/srv/app', P, AWAY);
    expect(harnessCreates()).toEqual([
      [{ projectId: P, hostId: AWAY, kind: 'terminal', directory: '/srv/app', harnessTerminal: { harness: 'claude', newSessionId: expect.any(String) } }],
    ]);
    expect(ids()).toEqual([]);
    expect(api.agent.start).not.toHaveBeenCalled();
  });

  it('main refusing the window says why in the tab with Try again (asked again from the approval); a consent refusal asks again', async () => {
    home('connected');
    mainCreates({ reason: 'failed', message: 'The terminal could not be opened on build-box: codex was not found there.' });
    const id = openPendingAgent(P, 'codex', '/srv/app', undefined, AWAY, 'terminal');
    away('connected');
    await vi.waitFor(() => expect(tabs()[0]?.pending?.phase).toBe('error'));
    expect(tabs()[0]?.pending?.error).toBe('The terminal could not be opened on build-box: codex was not found there.');
    mainCreates({ reason: 'agent-consent-required', message: 'agent-consent-required: /srv/app is not approved for codex' });
    await resolvePending(P, id);
    expect(tabs()[0]?.pending).toMatchObject({ phase: 'asking', error: '' });
    mainCreates();
    await startPending(P, id);
    expect(ids()).toEqual([]);
    expect(harnessCreates()).toHaveLength(3);
  });

  it('a waiting terminal tab closed before its host connects creates nothing', async () => {
    home('connected');
    const id = openPendingAgent(P, 'grok', '/srv/app', undefined, AWAY, 'terminal');
    await flush();
    cancelPending(P, id);
    away('connected');
    await flush();
    expect(harnessCreates()).toEqual([]);
    expect(api.agent.consentCheck).not.toHaveBeenCalled();
  });
});

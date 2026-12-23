/**
 * The resume list's earlier sessions and the archive / unarchive / delete gate (sessionActions.ts): main decides what a
 * listed session offers and refuses every other action, whatever the renderer sends. The cross-project cases over the
 * real manager and tab memory are in sessionHold.test.ts.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from '@shared/settings';
import type { AgentSessionInfo } from '@shared/agent/types';
import { SESSION_HELD_MESSAGE, SESSION_STARTING_MESSAGE } from '@shared/agent/sessionActions';
import { LOCAL_SCOPE, recordConsent, type ConsentStore } from './consent';
import { AGY_UNTITLED, listEarlierSessions, runSessionAction, type HoldDeps, type SessionActionDeps, type SessionListDeps } from './sessionActions';

let base = '';
let settings: AppSettings = DEFAULT_SETTINGS;
const store: ConsentStore = {
  load: () => settings,
  save: (patch) => (settings = normalizeSettings({ ...settings, ...patch })),
};
const both = ['archive', 'unarchive', 'delete'] as const;
const s = (id: string, extra: Partial<AgentSessionInfo> = {}): AgentSessionInfo => ({ id, title: id, updatedAt: 1, ...extra });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-session-actions-')));
  settings = DEFAULT_SETTINGS;
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/**
 * Held: a broker (any project) for `held-0002`, a remembered agent for `kept-0001` under Codex only, a cockpit-mux
 * terminal window (any project) for `tab-00000003` under Claude only.
 */
function hold(over: Partial<HoldDeps> = {}): HoldDeps & { brokers: ReturnType<typeof vi.fn>; remembered: ReturnType<typeof vi.fn> } {
  return {
    brokers: vi.fn(async () => [{ harness: 'claude', sessionId: 'held-0002' }, { harness: 'claude', sessionId: null }]),
    remembered: vi.fn(() => [{ harness: 'codex', sessionId: 'kept-0001' }]),
    terminals: vi.fn(async () => [{ harness: 'claude', sessionId: 'tab-00000003' }]),
    starting: () => false,
    ...over,
  } as never;
}

function listDeps(over: Partial<SessionListDeps> = {}): SessionListDeps & {
  listLocal: ReturnType<typeof vi.fn>;
  listHost: ReturnType<typeof vi.fn>;
  brokers: ReturnType<typeof vi.fn>;
} {
  return {
    isRemote: (id) => id === 'r1',
    listLocal: vi.fn(async () => [s('kept-0001', { actions: ['archive', 'delete'] }), s('held-0002', { actions: ['archive', 'delete'] })]),
    listHost: vi.fn(async () => [s('host-0001')]),
    markCockpit: async (_p, _h, found) => found,
    ...hold(),
    consentStore: store,
    consentScope: () => LOCAL_SCOPE,
    ...over,
  } as never;
}

describe('listEarlierSessions', () => {
  it('offers no action for a session held in the profile (same harness only)', async () => {
    const deps = listDeps();
    const found = await listEarlierSessions(deps, { projectId: 'p1', harness: 'claude', cwd: base, archived: false });
    expect(found).toEqual([s('kept-0001', { actions: ['archive', 'delete'] }), s('held-0002')]);
    expect(deps.listLocal).toHaveBeenCalledWith('claude', base, { archived: false });
    expect(deps.brokers).toHaveBeenCalledWith('p1');
  });

  it('offers no action for a session remembered by any project, or being resumed now', async () => {
    const remembered = await listEarlierSessions(listDeps(), { projectId: 'p1', harness: 'codex', cwd: base, archived: false });
    expect(remembered.map((x) => [x.id, x.actions])).toEqual([
      ['kept-0001', undefined],
      ['held-0002', ['archive', 'delete']],
    ]);
    const starting = await listEarlierSessions(listDeps({ starting: (h, id) => h === 'codex' && id === 'held-0002' }), {
      projectId: 'p1',
      harness: 'codex',
      cwd: base,
      archived: false,
    });
    expect(starting.map((x) => x.actions)).toEqual([undefined, undefined]);
  });

  it('offers no action at all when the brokers or the tab memory cannot be read (fail closed), and still lists', async () => {
    for (const over of [
      { brokers: async () => Promise.reject(new Error('helper gone')) },
      { remembered: () => { throw new Error('unreadable'); } },
      { terminals: async () => Promise.reject(new Error('mux daemon timed out')) },
    ]) {
      const deps = listDeps(over as never);
      const found = await listEarlierSessions(deps, { projectId: 'p1', harness: 'claude', cwd: base, archived: false });
      expect(found.map((x) => x.actions)).toEqual([undefined, undefined]);
      // Each row says why.
      expect(found.map((x) => x.actionsUnavailable)).toEqual([expect.stringMatching(/could not check which tabs hold these sessions: /), expect.any(String)]);
    }
  });

  it('does not read what holds sessions when nothing offers an action', async () => {
    const deps = listDeps({ listLocal: vi.fn(async () => [s('a-00000001')]) as never });
    await listEarlierSessions(deps, { projectId: 'p1', harness: 'codex', cwd: base, archived: true });
    expect(deps.brokers).not.toHaveBeenCalled();
  });
  it('lists a remote host through its helper, the archived list asked as such', async () => {
    const deps = listDeps();
    await listEarlierSessions(deps, { projectId: 'r1', harness: 'codex', cwd: '/srv/app', archived: true });
    expect(deps.listHost).toHaveBeenCalledWith('r1', 'codex', '/srv/app', { archived: true });
    expect(deps.listLocal).not.toHaveBeenCalled();
  });

  it("lists Pi only for a directory Pi is approved to run in, through the helper, in the resolved directory", async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    const deps = listDeps();
    // Not approved (or approved for another harness): nothing is read.
    await recordConsent(store, 'claude', dir);
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'pi', cwd: dir, archived: false })).resolves.toEqual([]);
    expect(deps.listHost).not.toHaveBeenCalled();
    await recordConsent(store, 'pi', dir);
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'pi', cwd: `${dir}/`, archived: false })).resolves.toEqual([
      s('host-0001'),
    ]);
    // A local project's Pi sessions too are read by the helper (Pi has no listing command), in the resolved path.
    expect(deps.listHost).toHaveBeenCalledWith('p1', 'pi', dir, { archived: false });
    expect(deps.listLocal).not.toHaveBeenCalled();
    // Pi keeps no archive.
    deps.listHost.mockClear();
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'pi', cwd: dir, archived: true })).resolves.toEqual([]);
    expect(deps.listHost).not.toHaveBeenCalled();
  });

  it('lists agy only for a directory agy is approved to run in, through the helper, in the resolved directory, on either side', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    const deps = listDeps({ listHost: vi.fn(async () => [s('3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b', { title: 'fix ‮the​ build\u0007', actions: ['archive', 'delete'] })]) });
    // Not approved for agy (approved for another harness): agy is not asked.
    await recordConsent(store, 'pi', dir);
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'agy', cwd: dir, archived: false })).resolves.toEqual([]);
    expect(deps.listHost).not.toHaveBeenCalled();
    await recordConsent(store, 'agy', dir);
    // The title is agy's text, cleaned; no action is ever offered (agy has no archive or delete), whatever came.
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'agy', cwd: `${dir}/`, archived: false })).resolves.toEqual([
      { id: '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b', title: 'fix the build', updatedAt: 1 },
    ]);
    expect(deps.listHost).toHaveBeenCalledWith('p1', 'agy', dir, { archived: false });
    expect(deps.listLocal).not.toHaveBeenCalled();
    // An untitled session is named as such; agy keeps no archive.
    deps.listHost.mockResolvedValueOnce([s('3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5c', { title: '​ ' })]);
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'agy', cwd: dir, archived: false })).resolves.toEqual([
      { id: '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5c', title: AGY_UNTITLED, updatedAt: 1 },
    ]);
    deps.listHost.mockClear();
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'agy', cwd: dir, archived: true })).resolves.toEqual([]);
    expect(deps.listHost).not.toHaveBeenCalled();
  });

  it('refuses a local directory that is not an absolute existing one', async () => {
    const deps = listDeps();
    await expect(listEarlierSessions(deps, { projectId: 'p1', harness: 'claude', cwd: 'rel', archived: false })).rejects.toThrow(/absolute/);
    await expect(
      listEarlierSessions(deps, { projectId: 'p1', harness: 'claude', cwd: join(base, 'missing'), archived: false }),
    ).rejects.toThrow(/not a directory/);
  });
});

function actionDeps(over: Partial<SessionActionDeps> = {}): SessionActionDeps & {
  actLocal: ReturnType<typeof vi.fn>;
  actHost: ReturnType<typeof vi.fn>;
  confirmDelete: ReturnType<typeof vi.fn>;
  listLocal: ReturnType<typeof vi.fn>;
} {
  return {
    isRemote: (id) => id === 'r1',
    ...hold(),
    listLocal: vi.fn(async (_h: string, _c: string, opts: { archived: boolean }) => [s('sess-0001', { title: 'Fix it', archived: opts.archived || undefined })]),
    listHost: vi.fn(async () => [s('sess-0001')]),
    confirmDelete: vi.fn(async () => true),
    actLocal: vi.fn(async () => undefined),
    actHost: vi.fn(async () => undefined),
    ...over,
  } as never;
}

const act = (deps: SessionActionDeps, req: Record<string, unknown>) =>
  runSessionAction(deps, { projectId: 'p1', harness: 'claude', cwd: base, sessionId: 'sess-0001', archived: false, action: 'archive', ...req } as never);

describe('runSessionAction', () => {
  it('archives and unarchives on this machine at once; a delete only after main\'s own confirm names it', async () => {
    const deps = actionDeps();
    await act(deps, { action: 'archive' });
    await act(deps, { action: 'unarchive', archived: true });
    expect(deps.actLocal.mock.calls).toEqual([
      ['claude', base, 'sess-0001', 'archive', false],
      ['claude', base, 'sess-0001', 'unarchive', true],
    ]);
    expect(deps.confirmDelete).not.toHaveBeenCalled();
    // Declined: nothing is deleted, whatever the renderer claims.
    deps.confirmDelete.mockResolvedValueOnce(false);
    await expect(act(deps, { action: 'delete', confirmed: true })).resolves.toBe('cancelled');
    expect(deps.actLocal).toHaveBeenCalledTimes(2);
    expect(deps.confirmDelete).toHaveBeenCalledWith('claude', s('sess-0001', { title: 'Fix it' }), base);
    await expect(act(deps, { action: 'delete', archived: true })).resolves.toBe('done');
    // The session is looked up in the state the list showed.
    expect(deps.listLocal).toHaveBeenLastCalledWith('claude', base, { archived: true });
    expect(deps.actLocal).toHaveBeenLastCalledWith('claude', base, 'sess-0001', 'delete', true);
  });

  it('refuses every Antigravity action before anything is asked or done (no archive or delete for agy)', async () => {
    const deps = actionDeps();
    for (const action of ['archive', 'unarchive', 'delete']) {
      await expect(act(deps, { harness: 'agy', sessionId: '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b', action })).rejects.toThrow(
        /Antigravity sessions cannot be archived or deleted/,
      );
    }
    expect(deps.actLocal).not.toHaveBeenCalled();
    expect(deps.actHost).not.toHaveBeenCalled();
    expect(deps.confirmDelete).not.toHaveBeenCalled();
  });

  it('deletes nothing the directory does not list, and asks nothing then', async () => {
    const deps = actionDeps();
    await expect(act(deps, { action: 'delete', sessionId: 'other-00001' })).rejects.toThrow(/no longer listed/);
    expect(deps.confirmDelete).not.toHaveBeenCalled();
    expect(deps.actLocal).not.toHaveBeenCalled();
  });

  it('checks the holders again after the dialog: a tab that took the session meanwhile stops the delete', async () => {
    const brokers = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ harness: 'claude', sessionId: 'sess-0001' }]);
    const deps = actionDeps({ brokers });
    await expect(act(deps, { action: 'delete' })).rejects.toThrow(SESSION_HELD_MESSAGE);
    expect(deps.confirmDelete).toHaveBeenCalledTimes(1);
    expect(deps.actLocal).not.toHaveBeenCalled();
  });

  it('checks the terminal windows again after the dialog: one opened on the session meanwhile stops the delete', async () => {
    const terminals = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ harness: 'claude', sessionId: 'sess-0001' }]);
    const deps = actionDeps({ terminals });
    await expect(act(deps, { action: 'delete' })).rejects.toThrow(SESSION_HELD_MESSAGE);
    expect(deps.confirmDelete).toHaveBeenCalledTimes(1);
    expect(terminals).toHaveBeenCalledTimes(2);
    expect(deps.actLocal).not.toHaveBeenCalled();
  });

  it('refuses every action on a session held in the profile, and when that cannot be read', async () => {
    const deps = actionDeps();
    for (const action of both) {
      await expect(act(deps, { action, sessionId: 'held-0002' })).rejects.toThrow(SESSION_HELD_MESSAGE);
    }
    await expect(act(deps, { harness: 'codex', sessionId: 'kept-0001' })).rejects.toThrow(SESSION_HELD_MESSAGE);
    await expect(act(deps, { sessionId: 'tab-00000003' })).rejects.toThrow(SESSION_HELD_MESSAGE);
    await expect(act(actionDeps({ starting: () => true }), {})).rejects.toThrow(SESSION_STARTING_MESSAGE);
    // The same id under another harness is another session.
    await expect(act(deps, { harness: 'codex', sessionId: 'held-0002' })).resolves.toBe('done');
    // A terminal window counts only under the harness it was started with.
    await expect(act(deps, { harness: 'codex', sessionId: 'tab-00000003' })).resolves.toBe('done');
    expect(deps.actLocal).toHaveBeenLastCalledWith('codex', base, 'tab-00000003', 'archive', false);
    for (const over of [
      { brokers: async () => Promise.reject(new Error('x')) },
      { remembered: () => { throw new Error('x'); } },
      { terminals: async () => Promise.reject(new Error('x')) },
    ]) {
      const blind = actionDeps(over as never);
      await expect(act(blind, {})).rejects.toThrow(/nothing was changed/);
      expect(blind.actLocal).not.toHaveBeenCalled();
    }
    expect(deps.actLocal).toHaveBeenCalledTimes(2);
    expect(deps.confirmDelete).not.toHaveBeenCalled();
  });

  it("routes a remote project's action to its host's helper, never this machine", async () => {
    const deps = actionDeps();
    await act(deps, { projectId: 'r1', harness: 'codex', cwd: '/srv/app', action: 'delete', archived: true });
    expect(deps.actHost).toHaveBeenCalledWith('r1', { harness: 'codex', cwd: '/srv/app', sessionId: 'sess-0001', action: 'delete', archived: true });
    expect(deps.actLocal).not.toHaveBeenCalled();
    expect(deps.listLocal).not.toHaveBeenCalled();
  });

  it('refuses an unknown action, a bad id and any Pi action before asking anything', async () => {
    const brokers = vi.fn(async () => []);
    const deps = actionDeps({ brokers });
    await expect(act(deps, { action: 'fork' })).rejects.toThrow(/invalid session action/);
    await expect(act(deps, { sessionId: '../x' })).rejects.toThrow(/invalid session id/);
    await expect(act(deps, { sessionId: 7 })).rejects.toThrow(/invalid session id/);
    await expect(act(deps, { harness: 'pi', action: 'delete' })).rejects.toThrow(/Pi sessions/);
    expect(brokers).not.toHaveBeenCalled();
    expect(deps.actLocal).not.toHaveBeenCalled();
  });
});
